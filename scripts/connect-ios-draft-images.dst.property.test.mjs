import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { drainSchedulerUntil, dstRunCount } from "../apps/desktop/src/main/__tests__/helpers/dst-kit";
import { DraftImages } from "../apps/ios/images";

// The codec is a stand-in: byte 0 says which picture it is, and 0 is damaged.
// Nothing leaves the scheduler: a real Blob and a real digest use other threads.
let decoding, urls;
const picture = (bytes, type) => Object.assign(new Blob([bytes], { type }), { arrayBuffer: async () => bytes.slice().buffer });
beforeEach(() => {
  vi.stubGlobal("createImageBitmap", blob => decoding(async () => {
    const data = new Uint8Array(await blob.arrayBuffer());
    if (!data[0]) throw new Error("Damaged");
    return { width: 10, height: 10, data, close() {} };
  }));
  vi.stubGlobal("document", { createElement: () => {
    let source;
    return { getContext: () => ({ drawImage: picture => { source = picture; }, fillRect() {} }),
      toBlob: (done, type) => done(picture(source.data, type)) };
  } });
  vi.spyOn(crypto.subtle, "digest").mockImplementation(async (_, bytes) => bytes.slice().buffer);
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
    const url = "blob:" + Math.random();
    urls.add(url);
    return url;
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(url => { urls.delete(url); });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const step = fc.oneof(
  { weight: 5, arbitrary: fc.record({ kind: fc.constant("paste"), count: fc.integer({ min: 1, max: 4 }), damaged: fc.nat({ max: 5 }) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("remove"), at: fc.nat({ max: 7 }) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("send"), refused: fc.boolean() }) },
  { weight: 1, arbitrary: fc.constant({ kind: "clear" }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("start"), failures: fc.nat({ max: 3 }) }) },
  { weight: 1, arbitrary: fc.constant({ kind: "restart" }) },
  { weight: 1, arbitrary: fc.constant({ kind: "lock" }) },
  { weight: 6, arbitrary: fc.record({ kind: fc.constant("wait"), steps: fc.integer({ min: 1, max: 6 }) }) },
);

/**
 * One draft from its first paste. It begins in the New Thread sheet, moves to
 * the thread it starts, and lives in that iPhone's storage from then on.
 * A locked iPhone refuses reads. (It also refuses writes, which the page
 * reports as its own failure, so this model leaves that out.)
 * `expected` is what the person was shown and did not remove or send.
 */
async function replay(steps, scheduler) {
  urls = new Set();
  // The bridge runs calls in the order they were made.
  let bridge = Promise.resolve(), locked = false, seed = 0, failures = 0, handed = new Set();
  const native = (label, run) => bridge = bridge.catch(() => {}).then(() => scheduler.schedule(Promise.resolve(), label)).then(run);
  decoding = run => scheduler.schedule(Promise.resolve(), "decode").then(run);
  const files = new Map(), sent = [];
  let durable = [], held = [];
  const store = {
    write: (id, bytes) => native("write", () => {
      if (handed.has(id) && failures-- > 0) throw new Error("storage-error");
      files.set(id, bytes);
    }),
    read: id => native("read", () => {
      if (locked) throw new Error("protected-data-unavailable");
      return files.get(id);
    }),
    save() {
      const stored = draft.stored;
      void native("save", () => { durable = stored; }).then(() => {
        const kept = new Set([...held.map(({ id }) => id), ...draft.ids]);
        return native("sweep", () => { for (const id of files.keys()) if (!kept.has(id)) files.delete(id); });
      }).catch(() => {});
    },
  };
  let draft = new DraftImages(), started = false;
  // Each image by its picture, with its identity in the draft once it has one.
  let expected = [];
  // Each step runs what follows from it, so the next one can be scheduled.
  const advance = async (steps = Infinity) => {
    for (let quiet = 0; quiet < 2 && steps > 0; steps--) {
      quiet = scheduler.count() ? 0 : quiet + 1;
      if (scheduler.count()) await scheduler.waitOne();
      await new Promise(resolve => setImmediate(resolve));
    }
  };
  const saved = async () => {
    let outcome;
    void Promise.resolve(draft.saved?.()).then(() => { outcome = "saved"; }, () => { outcome = "failed"; });
    await drainSchedulerUntil(scheduler, () => outcome);
    return outcome === "saved";
  };
  const shown = () => draft.list.map(({ bytes }) => bytes?.[0]);
  try {
    for (const step of steps) {
      if (step.kind === "wait") await advance(step.steps);
      if (step.kind === "paste") {
        const room = 8 - draft.count, before = new Set(draft.ids);
        const pictures = Array.from({ length: step.count }, (_, i) => i === step.damaged ? 0 : ++seed);
        draft.add(pictures.map(name => picture(new Uint8Array([name, 1, 2]), "image/png")));
        const ids = draft.ids.filter(id => !before.has(id));
        expect(ids).toHaveLength(Math.min(room, step.count));
        expected.push(...ids.map((id, i) => ({ id, picture: pictures[i] })));
      }
      if (step.kind === "remove" && draft.count) {
        const id = draft.ids[step.at % draft.count];
        draft.remove(id);
        expected = expected.filter(image => image.id !== id);
      }
      if (step.kind === "clear") {
        draft.clear();
        expected = [];
      }
      // Start waits for every image, and then the thread owns them.
      if (step.kind === "start" && !started && !draft.waiting) {
        started = true;
        // Writing the thread's files can fail, and Send tries again.
        failures = step.failures ?? 0;
        handed = new Set(draft.ids);
        void draft.keep(store).catch(() => {});
      }
      if (step.kind === "lock" && started) {
        locked = true;
        await advance(4);
        locked = false;
      }
      if (step.kind === "restart" && started && !locked) {
        // The page has said so if a file is still missing here.
        while (!await saved());
        await advance();
        expected = expected.filter(({ picture }) => picture);
        for (const { url } of draft.list) urls.delete(url);
        draft = new DraftImages(store);
        draft.reopen(durable);
        void draft.load();
      }
      if (step.kind === "send" && started && draft.count && !draft.waiting) {
        // A message that could not come back does not go out.
        if (!await saved() || !draft.count || draft.waiting) continue;
        const images = draft.stored, pictures = shown();
        held = images;
        draft.clear();
        await advance(3);
        if (step.refused && !draft.count) {
          draft.restore(images);
        } else {
          sent.push(...pictures);
          expected = expected.filter(({ id }) => !images.some(image => image.id === id));
        }
        held = [];
        store.save();
      }
    }
    await advance();
    // Opening the thread again reads whatever could not be read before.
    if (started) {
      void draft.load();
      while (!await saved());
    }
    await advance();
    expected = expected.filter(({ picture }) => picture);
    expect(shown()).toEqual(expected.map(({ picture }) => picture));
    expect(draft.waiting).toBe(false);
    expect(new Set(draft.list.map(({ url }) => url))).toEqual(urls);
    expect(sent).toEqual([...new Set(sent)]);
    if (started) {
      expect(durable.map(({ id }) => id)).toEqual(draft.ids);
      expect([...files.keys()].sort()).toEqual([...draft.ids].sort());
    }
  } finally { await advance(); }
}

/** Runs everything in the order it was asked for. */
function inOrder() {
  const waiting = [];
  return { count: () => waiting.length, waitOne: async () => waiting.shift()(),
    schedule: () => new Promise(resolve => { waiting.push(resolve); }) };
}
const paste = { kind: "paste", count: 1, damaged: 5 };
const wait = steps => ({ kind: "wait", steps });

it.each([
  ["a locked iPhone will not open", [{ kind: "start" }, paste, wait(6), { kind: "restart" }, { kind: "lock" }]],
  ["follows one removed while a new thread takes them over",
    [paste, paste, wait(3), { kind: "start" }, { kind: "remove", at: 0 }, wait(1)]],
  ["was not stored yet when its first message was refused",
    [{ ...paste, count: 2 }, wait(3), { kind: "start" }, { kind: "send", refused: true }]],
  ["could not be stored before its first message was refused",
    [paste, wait(3), { kind: "start", failures: 1 }, wait(1), { kind: "send", refused: true }]],
])("keeps an image that %s", (_, steps) => replay(steps, inOrder()));

it("puts saved images before those added since, once each, and does not save", () => {
  const save = vi.fn(), draft = new DraftImages({ write: vi.fn(), read: vi.fn(), save });
  const image = id => ({ id, type: "image/png", size: 1, digest: "" });
  draft.reopen([image("c")]);
  draft.reopen([image("a"), image("b"), image("c")]);
  expect(draft.ids).toEqual(["a", "b", "c"]);
  expect(save).not.toHaveBeenCalled();
});

it("keeps every image a person pasted until they remove or send it", async () => {
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 2, maxLength: 16, size: "max" }), fc.scheduler(), replay), { numRuns: dstRunCount(5) });
});
