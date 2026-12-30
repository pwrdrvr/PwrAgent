import fc from "fast-check";
import { expect, it } from "vitest";
import { newest, storable, ThreadCopy } from "../apps/ios/thread-copy";
import { Saved } from "../apps/ios/saved";
import { savedStore } from "./ios-saved-fixture.mjs";

const runs = Number(process.env.MBT_RUNS ?? 5);

// The owner is a list of messages. It answers with its newest page, or the
// page above the one it last sent, as connect-feed.ts does. A phone holds a
// copy from some earlier moment and joins pages to it.
const change = fc.oneof(
  { weight: 5, arbitrary: fc.record({ op: fc.constant("add"), count: fc.integer({ min: 1, max: 9 }) }) },
  fc.record({ op: fc.constant("edit"), at: fc.nat(40) }),
  fc.record({ op: fc.constant("remove"), at: fc.nat(40) }),
  fc.record({ op: fc.constant("rewind"), count: fc.integer({ min: 1, max: 30 }) }),
  { weight: 3, arbitrary: fc.record({ op: fc.constant("head") }) },
  { weight: 5, arbitrary: fc.record({ op: fc.constant("older") }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("disconnect") }) },
  { weight: 3, arbitrary: fc.record({ op: fc.constantFrom("think", "say") }) },
  fc.record({ op: fc.constant("restart") }),
);

/** What a page says of a message: when it was sent, the steps before it, and its images. */
function message(row) {
  const n = Number(row.key);
  return { ...row, at: n * 1000, ...(n % 3 === 0 && { steps: { count: n, failed: 0 } }),
    ...(n % 4 === 0 && { images: [{ message: row.key, ref: new Uint8Array([n]), key: "picture " + n }] }) };
}

function play(steps, size = 3) {
  let owner = [], id = 0, version = 0;
  const copy = new ThreadCopy();
  // It remembers two places to continue from, and forgets both with the
  // connection: above its last newest page, and above the last older one.
  let feed = {};
  const page = (end, paging) => {
    const start = Math.max(0, end - size);
    const next = start ? owner[start].key : undefined;
    feed = paging ? { earlier: next } : { head: next, earlier: next && feed.earlier };
    return [owner.slice(start, end), next];
  };
  const known = key => key !== undefined && (key === feed.head || key === feed.earlier);
  const index = key => owner.findIndex(row => row.key === key);
  // Every message this phone was ever sent, so nothing shown can be invented.
  const check = step => {
    // Thinking is the newest thing there is, and never part of a saved copy.
    const thinking = copy.rows.findIndex(row => row.origin === "thinking");
    if (thinking >= 0) expect([thinking, copy.fresh <= thinking]).toEqual([copy.rows.length - 1, true]);
    const keys = copy.lasting().map(row => row.key);
    expect(new Set(keys).size, "one row for each message").toBe(keys.length);
    // Rows keep the owner's order. This owner never moves a message. Only
    // below a marked gap can a row that the owner deleted be out of place.
    const kept = copy.rows.some(row => row.gap) ? keys.filter(key => index(key) >= 0) : keys;
    const places = kept.map(Number);
    expect(places, JSON.stringify(step)).toEqual([...places].sort((a, b) => a - b));
    // A page can be read only until the owner changes it. Pages join a run
    // that was exact when it was read.
    expect(copy.fresh).toBeLessThanOrEqual(copy.rows.length);
    for (const row of copy.rows.slice(copy.fresh + 1)) expect(row.gap).toBeUndefined();
  };
  const settle = () => {
    // Opened again and read to its start. Nothing below the newest page is
    // read twice on one connection, so an edit up there waits for the next one.
    copy.disconnect();
    feed = {};
    copy.head(...page(owner.length));
    check("head");
    for (let i = 0; copy.next; i++) {
      expect(i).toBeLessThan(200);
      expect(known(copy.next), "the owner still has this place").toBe(true);
      copy.older(...page(index(copy.next), true));
      check("older");
    }
  };
  for (const step of steps) {
    if (step.op === "add") for (let i = 0; i < step.count; i++) owner.push(message({ key: String(++id), role: "user", text: "m" + id }));
    else if (step.op === "edit" && owner.length) {
      const at = step.at % owner.length;
      owner = owner.with(at, { ...owner[at], text: "edit " + ++version });
    } else if (step.op === "remove" && owner.length) owner = owner.toSpliced(step.at % owner.length, 1);
    else if (step.op === "rewind") owner = owner.slice(0, -step.count);
    else if (step.op === "head") {
      const [rows, next] = page(owner.length);
      copy.head(rows, next);
      // What the owner just sent is on screen exactly, at the bottom.
      expect(copy.rows.slice(copy.rows.length - rows.length).map(({ gap: _, ...row }) => row)).toEqual(rows);
    } else if (step.op === "older") {
      if (copy.next === undefined) continue;
      expect(known(copy.next), "the owner still has this place").toBe(true);
      // The row it names can be gone. Then the owner says so.
      const at = index(copy.next);
      if (at < 0) copy.expire();
      else copy.older(...page(at, true));
    } else if (step.op === "think") copy.append({ key: "thinking " + ++version, role: "tool", origin: "thinking", text: "Hm" });
    else if (step.op === "say") {
      // Pushed to a phone that shows the newest messages. Its time comes with a page.
      const row = { key: String(++id), role: "user", text: "m" + id };
      const newest = copy.fresh < copy.rows.length && copy.lasting().at(-1)?.key === owner.at(-1)?.key;
      owner.push(message(row));
      if (newest) copy.append(row);
    } else if (step.op === "disconnect") {
      const before = copy.lasting();
      copy.disconnect();
      feed = {};
      // Each row is the same one, so its node and its saved copy are left alone.
      expect(copy.rows.length).toBe(before.length);
      expect(copy.rows.every((row, i) => row === before[i])).toBe(true);
    } else if (step.op === "restart") {
      const rows = structuredClone(copy.lasting().map(storable)), { earlier } = copy;
      copy.restore(rows, earlier);
      feed = {};
      expect(copy.rows).toEqual(rows);
    }
    check(step);
  }
  // Rows missing between two shown neighbours are always announced.
  settle();
  expect(copy.rows).toEqual(owner);
  expect(copy.earlier).toBe(false);
}

it("ends equal to the owner, in the owner's order at every step, from any saved copy", () => {
  fc.assert(fc.property(fc.array(change, { minLength: 4, maxLength: 40, size: "max" }), steps => play(steps)), { numRuns: runs });
});

it("never moves a saved row that the owner deleted", () =>
  play([{ op: "add", count: 10 }, { op: "head" }, { op: "add", count: 20 }, { op: "remove", at: 7 }]));

it("drops thinking with the connection, and writes a message with images once", () => {
  play([{ op: "add", count: 2 }, { op: "head" }, { op: "think" }, { op: "disconnect" }, { op: "head" }]);
  // Nothing of the old page is in the new one, so all of it stays above.
  play([{ op: "add", count: 3 }, { op: "head" }, { op: "think" }, { op: "add", count: 9 }, { op: "head" }]);
  const row = message({ key: "4", role: "user", text: "m4" });
  expect(storable(row)).toEqual({ ...row, images: 1 });
  expect(storable(row)).toBe(storable(row));
});

it("says there is a gap exactly when messages are missing", () => {
  const rows = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => ({ key: String(from + i), role: "user", text: "m" }));
  const gaps = copy => copy.rows.filter(row => row.gap).map(row => row.key);
  const copy = new ThreadCopy();
  copy.restore(rows(1, 6), false);
  copy.head(rows(18, 20), "18");
  expect(gaps(copy)).toEqual(["18"]);
  // A second absence before the first gap closed keeps both.
  copy.disconnect();
  copy.head(rows(28, 30), "28");
  expect(gaps(copy)).toEqual(["18", "28"]);
  for (const from of [25, 22, 19]) copy.older(rows(from, from + 2), String(from));
  expect(gaps(copy)).toEqual(["18"]);
  for (const from of [16, 13, 10, 7]) copy.older(rows(from, from + 2), String(from));
  expect(gaps(copy)).toEqual(["7"]);
  copy.older(rows(4, 6), "4");
  expect(gaps(copy)).toEqual([]);
  expect(copy.rows.map(row => row.key)).toEqual(rows(1, 30).map(row => row.key));
  // An adjoining page with nothing new in between is not a gap.
  const next = new ThreadCopy();
  next.restore(rows(1, 6), false);
  next.head(rows(5, 8), "5");
  expect(gaps(next)).toEqual([]);
});

// The same writer against a store that can fail, be cleared or evict at any time.
const write = fc.oneof(
  { weight: 5, arbitrary: fc.record({ op: fc.constant("keep"), ids: fc.uniqueArray(fc.nat(12), { maxLength: 8 }), text: fc.nat(2) }) },
  { weight: 3, arbitrary: fc.record({ op: fc.constant("flush") }) },
  fc.record({ op: fc.constantFrom("fail", "clear", "restart", "drop") }),
);
it("stores exactly the last rows it was given, whatever failed or was cleared before", async () => {
  await fc.assert(fc.asyncProperty(fc.array(write, { minLength: 4, maxLength: 24, size: "max" }), async steps => {
    const store = savedStore(), host = { id: "h", device: "d" };
    let failing = false, wanted = [];
    const content = items => () => ({ items, meta: { at: Date.now() } });
    const call = async body => {
      if (failing) { failing = false; throw new Error("locked"); }
      return store.handle(body);
    };
    let saved = new Saved(call), copy = saved.thread(host, "t");
    for (const step of steps) {
      if (step.op === "keep") {
        wanted = step.ids.map(id => ({ id: String(id), value: { key: String(id), text: String(step.text) } }));
        copy.keep(content(wanted), 60000);
      } else if (step.op === "flush") await saved.flush();
      else if (step.op === "fail") failing = true;
      else if (step.op === "clear") await saved.clear().catch(() => {});
      else if (step.op === "drop") {
        const old = copy;
        failing = false;
        old.keep(content(wanted), 60000);
        const writing = old.flush();
        await saved.drop(host);
        await writing;
        old.keep(content(wanted), 0);
        await old.flush();
        expect(store.copies.size).toBe(0);
        copy = saved.thread(host, "t");
        wanted = [];
      } else {
        // The page was killed. What it did not write is gone, never mixed.
        saved = new Saved(call);
        copy = saved.thread(host, "t");
        failing = false;
        await copy.read();
      }
    }
    failing = false;
    copy.keep(content(wanted), 60000);
    await saved.flush();
    const after = await new Saved(call).thread(host, "t").read();
    expect(after?.items ?? []).toEqual(wanted.map(({ value }) => value));
  }), { numRuns: runs });
});

it("writes nothing more for a computer that the person forgot", async () => {
  const store = savedStore(), saved = new Saved(async body => store.handle(body)), host = { id: "h", device: "d" };
  const content = () => ({ items: [{ id: "1", value: { text: "secret" } }], meta: { at: Date.now() } });
  const open = saved.thread(host, "t", "remote");
  open.keep(content, 0);
  await saved.flush();
  await saved.forget(host);
  // Its dashboard is still closing.
  for (const copy of [open, saved.list(host), saved.thread(host, "t", "remote")]) copy.keep(content, 0);
  await saved.flush();
  expect(store.copies.size).toBe(0);
  // Another pairing with that computer has another key.
  saved.list({ id: "h", device: "new" }).keep(content, 0);
  await saved.flush();
  expect(store.copies.size).toBe(1);
});

it("limits a saved thread to 500 rows and two MiB of UTF-8 text, including a growing emoji row", () => {
  const limit = 2 * 1024 * 1024;
  const row = (id, text) => ({ key: String(id), role: "assistant", text });
  const bound = rows => {
    let bytes = 0, count = 0;
    for (const entry of [...rows].reverse()) {
      bytes += Buffer.byteLength(entry.text);
      if (bytes > limit || count === 500) break;
      count++;
    }
    const saved = newest(rows);
    expect(saved.rows.length).toBe(count);
    expect(saved.more).toBe(count < rows.length);
    expect(saved.rows[0]).toBe(rows[rows.length - count]);
  };
  const copy = new ThreadCopy();
  copy.restore([row(0, "λ"), row(1, "🪟".repeat(limit / 4 - 1))], false);
  bound(copy.rows);
  for (const text of ["λ", "\uD83E", "\uDE9F", "!", "終"]) {
    copy.grow("1", text);
    bound(copy.rows);
  }
  bound(Array.from({ length: 501 }, (_, i) => row(i, "text")));
});

it("reuses immutable text lengths across appends and saved-copy checks at independent sizes", () => {
  for (const old of [16, 32, 64]) for (const updates of [2, 4, 8]) {
    let reads = 0;
    const rows = Array.from({ length: old }, (_, i) => ({
      key: String(i), role: "assistant", get text() { reads++; return "unchanged"; },
    }));
    for (let i = 0; i < updates; i++) newest([...rows, { key: "last", role: "assistant", text: "λ".repeat(i) }]);
    expect(reads).toBe(old);
  }
});
