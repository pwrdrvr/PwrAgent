import { createHash } from "node:crypto";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { Pwf3CoreFeature, Pwf3PeerRole as PeerRole, WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { authorizePwf3Operation, connectImagePiece, maxConnectImageBytes, maxConnectImages } from "@pwragent/shared/contracts/pwf3-registry";
import { turnDispatch } from "../../../../../packages/federation/relay/viewer";
import { fit } from "../../../../../apps/ios/images";
import { ConnectImages, type ConnectImagesPort, type TurnImage } from "../federation/connect-images";

vi.mock("electron", () => ({ nativeImage: {} }));

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

/** A header a real reader accepts, padded to the length a test needs. */
function png(length: number, seed: number, width = 40, height = 30) {
  const data = Buffer.alloc(length, seed);
  data.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  data.writeUInt32BE(width, 16);
  data.writeUInt32BE(height, 20);
  return data;
}
const digest = (data: Buffer) => createHash("sha256").update(data).digest();
const named = (data: Buffer): TurnImage => ({ digest: digest(data), type: "image/png" });
const caller = (receipts: string, scopes = 7n) => ({ receipts, allows: (mask: bigint) => (scopes & mask) === mask });
const nowhere = async () => { throw new Error("No thread"); };

function put(data: Buffer, offset: number, claim: { length?: number; type?: string; digest?: Buffer; piece?: Buffer } = {}) {
  return tuple("put", claim.digest ?? digest(data), claim.type ?? "image/png", claim.length ?? data.length, offset,
    claim.piece ?? data.subarray(offset, offset + connectImagePiece));
}
const offsets = (data: Buffer) => Array.from({ length: Math.ceil(data.length / connectImagePiece) }, (_, i) => i * connectImagePiece);

function owner(extend: Partial<ConnectImagesPort> = {}) {
  const stored: Buffer[] = [];
  const images = new ConnectImages({
    refusal: async () => undefined,
    stage: async bytes => {
      stored.push(Buffer.from(bytes));
      return { type: "localImage", path: "/staged/" + stored.length };
    },
    ...extend,
  });
  const upload = async (from: string, data: Buffer) => {
    let reply;
    const name = digest(data);
    for (const offset of offsets(data)) reply = (await images.call(put(data, offset, { digest: name }), caller(from), nowhere)).get(1);
    return reply;
  };
  return { images, stored, upload };
}

// The model is the set of pieces each phone has delivered, and when it last
// sent one. A turn gets exactly its own complete images, in its own order.
it("gives a turn its images only when that phone delivered every piece", async () => {
  const pictures = [png(60, 1), png(connectImagePiece, 2), png(connectImagePiece + 1, 3), png(2 * connectImagePiece + 5, 4)];
  const phone = fc.constantFrom("a", "b"), picture = fc.nat({ max: pictures.length - 1 });
  const step = fc.oneof(
    { weight: 8, arbitrary: fc.record({ kind: fc.constant("put" as const), phone, picture, piece: fc.nat({ max: 2 }) }) },
    { weight: 3, arbitrary: fc.record({ kind: fc.constant("turn" as const), phone, pictures: fc.uniqueArray(picture, { minLength: 1 }) }) },
    { weight: 1, arbitrary: fc.record({ kind: fc.constant("wait" as const), minutes: fc.integer({ min: 1, max: 12 }) }) },
  );
  await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 40, size: "max" }), async steps => {
    const { images, stored } = owner();
    const held = new Map<string, { pieces: Set<number>; at: number }>();
    let minute = 0;
    const whole = (key: string, data: Buffer) => held.get(key)?.pieces.size === offsets(data).length;
    try {
      for (const step of steps) {
        if (step.kind === "wait") {
          for (let i = 0; i < step.minutes; i++) {
            minute++;
            await vi.advanceTimersByTimeAsync(60_000);
            for (const [key, { at }] of held) if (minute - at > 10) held.delete(key);
          }
        } else if (step.kind === "put") {
          const data = pictures[step.picture]!, all = offsets(data), offset = all[step.piece % all.length]!;
          const key = step.phone + step.picture;
          const entry = held.get(key) ?? { pieces: new Set(), at: minute };
          held.set(key, { pieces: entry.pieces.add(offset), at: minute });
          const reply = await images.call(put(data, offset), caller(step.phone), nowhere);
          expect(reply.get(1)).toBe(whole(key, data));
        } else {
          const chosen = step.pictures.map(i => pictures[i]!);
          const before = stored.length;
          const turn = images.stage(step.phone, chosen.map(named), { backend: "codex" });
          if (step.pictures.every(i => whole(step.phone + i, pictures[i]!))) {
            expect(await turn).toHaveLength(chosen.length);
            expect(stored.slice(before).map(data => chosen.findIndex(image => image.equals(data)))).toEqual(chosen.map((_, i) => i));
            images.release(step.phone, chosen.map(named));
            // They stay for another message that already counts on them.
            for (const i of step.pictures) held.get(step.phone + i)!.at = minute;
          } else {
            await expect(turn).rejects.toMatchObject({ code: E.ERR_RESOURCE_NOT_FOUND });
            expect(stored).toHaveLength(before);
          }
        }
      }
    } finally { images.dispose(); }
    // Nothing is left running for a computer that holds no images.
    expect(vi.getTimerCount()).toBe(0);
  }), { numRuns: 60, examples: [
    // A turn refused for one image once kept the others longer.
    [[{ kind: "put", phone: "b", picture: 0, piece: 0 }, { kind: "wait", minutes: 2 }, { kind: "turn", phone: "b", pictures: [0, 1] },
      { kind: "wait", minutes: 9 }, { kind: "turn", phone: "b", pictures: [0] }]],
    [[{ kind: "put", phone: "a", picture: 2, piece: 0 }, { kind: "put", phone: "a", picture: 2, piece: 1 }, { kind: "wait", minutes: 6 },
      { kind: "turn", phone: "a", pictures: [2, 0] }, { kind: "wait", minutes: 5 }, { kind: "put", phone: "a", picture: 2, piece: 0 }]],
  ] });
});

it("keeps an image that another message counts on when a turn has used it", async () => {
  const { images, upload } = owner();
  const data = png(100, 1);
  await upload("a", data);
  await images.stage("a", [named(data)], { backend: "codex" });
  // The phone sends the same picture to another thread, and is told it is here.
  expect(await upload("a", data)).toBe(true);
  images.release("a", [named(data)]);
  expect(await images.stage("a", [named(data)], { backend: "codex" })).toHaveLength(1);
  images.dispose();
});

it("drops an image whose bytes do not match its name", async () => {
  const { images } = owner();
  const data = png(100, 1);
  const damaged = Buffer.from(data).fill(9, 50);
  await expect(images.call(put(data, 0, { piece: damaged }), caller("a"), nowhere)).rejects.toMatchObject({
    code: E.ERR_INVALID_REQUEST, message: "An image was damaged on the way. Try again." });
  expect(images.has("a", [named(data)])).toBe(false);
  expect((await images.call(put(data, 0), caller("a"), nowhere)).get(1)).toBe(true);
});

it("makes room by forgetting that phone’s oldest images, never another phone’s", async () => {
  const { images, upload } = owner();
  const big = (seed: number) => png(maxConnectImageBytes, seed);
  const pictures = Array.from({ length: maxConnectImages }, (_, i) => big(i + 1));
  await upload("b", png(500, 99));
  for (const picture of pictures) {
    await upload("a", picture);
    vi.advanceTimersByTime(1000);
  }
  await upload("a", big(50));
  expect(pictures.map(picture => images.has("a", [named(picture)]))).toEqual([false, ...Array(7).fill(true)]);
  expect(images.has("b", [named(png(500, 99))])).toBe(true);
  // Every phone together has a limit too. The refused one loses nothing.
  for (const picture of pictures) await upload("c", picture);
  for (const picture of pictures.slice(1)) await upload("d", picture);
  await expect(images.call(put(big(60), 0), caller("d"), nowhere)).rejects.toMatchObject({ code: E.ERR_OVERLOADED_BUSY });
  expect(images.has("d", pictures.slice(1).map(named))).toBe(true);
  // An image a turn already used makes room for any phone.
  images.release("c", [named(pictures[3]!)]);
  await images.call(put(big(60), 0), caller("d"), nowhere);
  expect(pictures.map(picture => images.has("c", [named(picture)]))).toEqual([true, true, true, false, true, true, true, true]);
  images.dispose();
});

// Every new upload looks at that phone's others. Tiny images never reach the
// byte limit, so without a count the work and the memory grew without end.
it("holds a bounded number of images for one phone, however small", async () => {
  const { images, upload } = owner();
  const tiny = Array.from({ length: 5 * maxConnectImages }, (_, i) => Buffer.from([i]));
  for (const data of tiny) {
    await upload("a", data);
    vi.advanceTimersByTime(1);
  }
  expect(tiny.map(data => images.has("a", [named(data)]))).toEqual(tiny.map((_, i) => i >= maxConnectImages));
  images.dispose();
});

it.each<[string, Buffer]>([
  ["bytes that are not a PNG", Buffer.alloc(100, 7)],
  ["a header that promises too many pixels", png(100, 1, 10_000, 10_000)],
  ["a header without a size", png(100, 1, 0, 0)],
])("never decodes %s", async (_, data) => {
  const stage = vi.fn();
  const { images, upload } = owner({ stage });
  await upload("a", data);
  await expect(images.stage("a", [named(data)], { backend: "codex" })).rejects.toMatchObject({ code: E.ERR_INVALID_REQUEST });
  expect(stage).not.toHaveBeenCalled();
});

it("never tells the phone why its image could not be stored", async () => {
  const { images, upload } = owner({ stage: async () => { throw new Error("ENOSPC /Users/person/.pwragent"); } });
  await upload("a", png(100, 1));
  await expect(images.stage("a", [named(png(100, 1))], { backend: "codex" }))
    .rejects.toThrow("An image could not be read on that computer. Remove it and send again.");
});

it("takes nothing from a phone that may only read, or that loses access while it asks", async () => {
  const check = tuple("check", undefined, tuple("codex", "model"));
  const { images } = owner();
  for (const params of [check, put(png(100, 1), 0)]) {
    await expect(images.call(params, caller("a", 3n), nowhere)).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  }
  let scopes = 7n;
  const revoked = owner({ refusal: async () => { scopes = 3n; return "Secret model"; } });
  await expect(revoked.images.call(check, { receipts: "a", allows: mask => (scopes & mask) === mask }, nowhere))
    .rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
});

it("refuses the turn when the thread’s model cannot see images", async () => {
  const { images, stored, upload } = owner({ refusal: async ({ model }) => model === "blind" ? "Blind can’t read images." : undefined });
  await upload("a", png(100, 1));
  const chosen = [named(png(100, 1))];
  await expect(images.stage("a", chosen, { backend: "codex", model: "blind" })).rejects.toThrow("Blind can’t read images.");
  expect(stored).toEqual([]);
  expect(await images.stage("a", chosen, { backend: "codex", model: "sees" })).toHaveLength(1);
});

it("accepts image names on a turn only from a phone, on a current link, within the limits", async () => {
  const support = { coreFeatureBits: Pwf3CoreFeature.CORE_NATIVE | 0x1ffn, profiles: new Map(Array.from({ length: 13 }, (_, i) => [i + 1, 9])) };
  const authorize = (method: string, params: DetCbor, { role = PeerRole.client as PeerRole, phone = true, version = 9 } = {}) =>
    authorizePwf3Operation(role, { ...support, profiles: new Map(support.profiles).set(13, version), authenticatedConnectIngress: phone },
      7n, method, params);
  const turn = (count: number) => turnDispatch("owner", tuple("thread", "codex"), "request", 1, "Look",
    Array.from({ length: count }, (_, i) => named(png(100, i))));
  expect(authorize("command.dispatch", await turn(maxConnectImages))).toBeUndefined();
  await expect(turn(maxConnectImages + 1)).rejects.toThrow();
  // The typed sender refuses overlong input. A peer can still send those bytes.
  const overlong = await turn(maxConnectImages);
  const input = overlong.get(7) as Map<number, DetCbor>;
  const images = input.get(23) as DetCbor[];
  input.set(23, [...images, images[0]!]);
  expect(authorize("command.dispatch", overlong)).toBe(E.ERR_INVALID_REQUEST);
  expect(authorize("command.dispatch", await turn(1), { phone: false })).toBe(E.ERR_SCOPE_DENIED);
  expect(authorize("command.dispatch", await turn(1), { role: PeerRole.gateway })).toBe(E.ERR_SCOPE_DENIED);
  expect(authorize("command.dispatch", await turn(1), { version: 8 })).toBe(E.ERR_PROFILE_UNSUPPORTED);
  expect(authorize("command.dispatch", await turn(0), { phone: false, version: 8 })).toBeUndefined();

  const data = png(connectImagePiece + 10, 1);
  expect(authorize("connect.image", put(data, connectImagePiece))).toBeUndefined();
  for (const wrong of [
    put(data, 1), put(data, 0, { piece: data.subarray(0, 10) }), put(data, 0, { type: "image/gif" }),
    put(data, 0, { type: "image/svg+xml" }), put(data, 0, { length: maxConnectImageBytes + 1 }),
    tuple("check"), tuple("check", tuple("thread", "codex"), tuple("codex")),
  ]) expect(authorize("connect.image", wrong)).toBe(E.ERR_INVALID_REQUEST);
  expect(authorize("connect.image", put(data, 0), { phone: false })).toBe(E.ERR_SCOPE_DENIED);
});

it("fits any picture into one provider image without changing its shape", () => {
  const side = fc.integer({ min: 1, max: 20_000 });
  fc.assert(fc.property(side, side, (width, height) => {
    const size = fit(width, height);
    const patches = (w: number, h: number) => Math.ceil(w / 32) * Math.ceil(h / 32);
    expect(patches(size.width, size.height)).toBeLessThanOrEqual(4096);
    if (patches(width, height) <= 4096) {
      expect(size).toEqual({ width, height });
      return;
    }
    // A pixel of rounding on either side, and not much smaller than it must be.
    expect(Math.abs(size.width - size.height * width / height)).toBeLessThanOrEqual(Math.max(1, width / height) + 1);
    expect(size.width * size.height).toBeGreaterThan(Math.min(width, height) < 64 ? 0 : 0.7 * 4096 * 1024);
  }));
});
