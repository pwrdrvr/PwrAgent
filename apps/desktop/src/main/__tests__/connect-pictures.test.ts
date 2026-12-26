import { createHash } from "node:crypto";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { AppServerThreadMessage } from "@pwragent/shared/contracts/normalized-app-server";
import { WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { connectImagePiece } from "@pwragent/shared/contracts/pwf3-registry";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { historyPage, type HistoryPosition } from "../federation/connect-history";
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
        refs.set(JSON.stringify(row), listed.get(row.id)![0]!.ref);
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
  const ref = named.get("a")![0]!.ref;
  const { pictures } = store(files), newest = vi.fn(async () => [message("a", "image:1")]);
  expect(Buffer.from((await pictures.call(get(one, "a", ref), allowed, newest)).get(4) as Uint8Array).toString()).toBe("one");
  await pictures.call(get(one, "a", ref), allowed, newest);
  expect(newest).toHaveBeenCalledTimes(1);
});

it("delivers nothing when access ends while the file is read", async () => {
  const file = Promise.withResolvers<PictureFile>();
  const pictures = new ConnectPictures({ describe: async (_thread, messages) => messages, read: () => file.promise });
  const ref = (await pictures.list(one, [message("a", "image:1")])).get("a")![0]!.ref;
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
    const ref = (await pictures.list(one, [message("a", "image:1")])).get("a")![0]!.ref;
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
  await expect(pictures.call(get(one, "a", listed.get("a")![0]!.ref), allowed, none)).rejects.toMatchObject({ code: E.ERR_RESOURCE_NOT_FOUND });
});

type Shown = { id: string; pictures: Map<number, DetCbor>[] };
/** Every page of one thread, from the newest message to the oldest, as a phone reads them. */
async function pages(pictures: ConnectPictures, messages: AppServerThreadMessage[], limit: number) {
  const replay = { entries: [], messages, pagination: { supportsPagination: true, hasPreviousPage: false } };
  const capture = { epoch: 0n, seq: 0n };
  const found: { size: number; items: Shown[]; kept: string }[] = [];
  let position: HistoryPosition | undefined;
  do {
    const named = position?.cache ? undefined : await pictures.list(one, messages);
    const page = historyPage(position?.cache ? undefined : replay, position, limit, false, capture,
      { named, rows: pictures.rows.bind(pictures) })!;
    position = page.next;
    found.push({
      size: encodeCbor(page.turns as DetCbor).length, kept: JSON.stringify(position ?? null, (_key, value) => typeof value === "bigint" ? String(value) : value),
      items: page.turns.flatMap(turn => (turn.get(2) as Map<number, DetCbor>[]).filter(item => item.has(6))
        .map(item => ({ id: item.get(1) as string, pictures: item.get(6) as Map<number, DetCbor>[] }))),
    });
  } while (position);
  return found;
}

it("carries each picture once, on the first part of its message, in pages that fit a frame and keep no path", async () => {
  await fc.assert(fc.asyncProperty(
    fc.uniqueArray(fc.record({
      // The history renames an ID that is too long, or that looks like one of its own.
      id: fc.oneof(fc.string({ minLength: 1, maxLength: 6 }), fc.constant("part-0-x"), fc.constant("m".repeat(600))),
      text: fc.tuple(fc.constantFrom("a", "語", "😀"), fc.constantFrom(0, 5, 3000, 9000, 16000, 40000)).map(([char, count]) => char.repeat(count / char.length)),
      count: fc.constantFrom(0, 1, 3, 40, 255),
      long: fc.boolean(),
    }), { selector: row => row.id, minLength: 1, maxLength: 5 }),
    fc.constantFrom(1, 10),
    async (rows, limit) => {
      const url = (row: number, i: number) => "image:" + row + "/" + i;
      const messages = rows.map(({ id, text, count, long }, row): AppServerThreadMessage => ({
        id, role: "user", text, parts: Array.from({ length: count }, (_, i) => ({
          type: "image", url: url(row, i), width: 0xffffffff, height: 0xffffffff, alt: "語".repeat(long ? 160 : 1),
          sourceUrl: "file:///private/" + (long ? "d/".repeat(1500) : "") + row + "/" + i + ".png",
        })),
      }));
      const read: string[] = [];
      const pictures = new ConnectPictures({ describe: async (_thread, all) => all,
        read: async (_thread, at) => { read.push(at); return { bytes: Buffer.from(at), mediaType: "image/png" }; } });
      const found = await pages(pictures, messages, limit);
      for (const { size, kept } of found) {
        // The frame also holds the reply around the page.
        expect(size).toBeLessThan(65536 - 512);
        expect(kept).not.toContain("/private/");
        expect(kept).not.toContain("image:");
      }
      const items = found.flatMap(page => page.items);
      expect(items.map(item => item.pictures.length).sort()).toEqual(rows.map(row => row.count).filter(Boolean).sort());
      for (const { id, pictures: shown } of items) {
        const last = shown.at(-1)!;
        const reply = await pictures.call(get(one, id, last.get(1)!), allowed, none);
        const [row, i] = Buffer.from(reply.get(4) as Uint8Array).toString().slice(6).split("/").map(Number);
        expect([rows[row!]!.count, i]).toEqual([shown.length, shown.length - 1]);
        // A few pictures with ordinary addresses keep them, so an answer can place them.
        if (shown.length <= 3 && !rows[row!]!.long) expect(last.get(4)).toBe("file:///private/" + row + "/" + i + ".png");
      }
    }), { numRuns: 60, examples: [
      [[{ id: "a", text: "語".repeat(16000), count: 255, long: true }], 10],
      [[{ id: "m".repeat(600), text: "", count: 1, long: false }], 10],
      // The words fit in one page together. Their pictures do not.
      [["a", "b", "c", "d", "e"].map(id => ({ id, text: "語".repeat(3000), count: 255, long: true })), 10],
    ] });
});
