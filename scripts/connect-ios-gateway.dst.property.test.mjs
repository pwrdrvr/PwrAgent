import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { gatewaySession } from "../apps/ios/gateway";
import { ReadError, tuple } from "../packages/federation/relay/viewer";
import { encodeBytes } from "../packages/federation/src/pwf3/cbor-values";
import { WireErrorCode } from "../packages/shared/src/contracts/pwf3";

// The paired computer sends every change of the newest threads. The pages below
// them belong to one exact revision, so the phone reads them again after each
// change. However often threads change, and whatever else happens:
//   - a change that arrived shows at once, however many pages are on screen,
//   - a thread is listed once, and one that left the newest page is gone,
//   - the reads below it do not grow with the number of changes, nor end the link,
//   - a list from storage stays as long as it was until its pages are read again, and
//   - once it is quiet, the list is exactly what the computer has.
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const size = 3, host = { id: "phone" }, rtt = 60;
const byTime = (a, b) => b.time - a.time || (a.id < b.id ? -1 : 1);

class Gateway {
  constructor(pages = 4) {
    this.threads = Array.from({ length: size * pages + 1 }, (_, i) => ({
      id: "t" + String(i).padStart(3, "0"), time: 1000 - i, owner: i % 4 === 3 ? "mini" : "studio",
    }));
  }
  shares = true; clock = 2000; seq = 0; log = []; reads = []; published = 0; failed = 0; link = 0;
  requests = 0; bytes = 0;
  charge(body) { this.bytes += encodeBytes(body).byteLength; }
  sorted() { return this.threads.filter(({ owner }) => this.shares || owner === "studio").sort(byTime); }
  row({ id, time, owner }) { return tuple(owner, new Map([[1, id], [4, id + "@" + time], [8, BigInt(time)], [17, "codex"]])); }
  coverage() { return tuple([tuple("studio", "included", 7), tuple("mini", this.shares ? "included" : "unavailable", 7)], undefined, "studio"); }
  revision() { return Uint8Array.of(this.seq >> 8, this.seq & 255); }
  // Encode the offset in each opaque fixture token only so
  // the request log can identify an expired handle without accepting it.
  epoch = 0; serial = 0;
  cursor(from) {
    const token = new Uint8Array(32), fields = new DataView(token.buffer);
    fields.setUint32(0, ++this.serial);
    fields.setUint32(4, from);
    this.checkpoint = token;
    return token;
  }

  /** Changes leave together, a moment after the first. A page asked for in that moment is already refused. */
  publish() {
    clearTimeout(this.leaving);
    if (!this.leaving) return;
    this.leaving = undefined;
    this.seq++;
    this.checkpoint = this.lastInput = undefined;
    const head = this.sorted().slice(0, size);
    this.log.push(new Map([[2, BigInt(this.seq - 1)], [3, BigInt(this.seq)], [6, BigInt(this.epoch)], [4, [new Map([
      [1, this.revision()], [2, head.map(({ id, owner }) => tuple(owner, "codex", id))], [3, head.map(row => this.row(row))], [4, this.coverage()],
      ...(this.sorted().length > size ? [[5, this.cursor(size)]] : [])])]]]));
    this.follower?.();
  }

  connect(replayFirst = false) {
    const link = ++this.link, up = () => link === this.link;
    let open = 0;
    this.follower = undefined;
    const viewer = { scopes: 15,
      closeDashboard: () => { open++; this.follower = undefined; },
      followDashboard: (cursor, port) => {
        this.requests++;
        this.charge(cursor);
        const mine = ++open, active = () => up() && mine === open;
        let sent = Number(cursor.get(2));
        const send = () => {
          while (sent < this.seq) {
            const batch = this.log[sent++];
            setTimeout(() => { if (active()) port.batch(batch); }, rtt / 2);
          }
        };
        setTimeout(() => {
          if (!active()) return;
          if (Number(cursor.get(1)) !== this.epoch) {
            return port.reset(new ReadError(WireErrorCode.ERR_CURSOR_EXPIRED));
          }
          this.follower = send;
          if (replayFirst) send();
          setTimeout(() => { if (active()) port.ready(); }, rtt / 2);
          send();
        }, rtt / 2);
      },
      read: async (_method, params) => {
        const cursor = params.get(3), from = cursor ? new DataView(cursor.buffer, cursor.byteOffset).getUint32(4) : 0;
        this.requests++;
        this.charge(params);
        this.reads.push({ at: Date.now(), below: !!cursor, from });
        await new Promise(resolve => setTimeout(resolve, rtt / 2));
        if (!up()) throw new Error("Connection lost");
        const reply = () => {
          // A rejected or missing request never advances the checkpoint.
          const rejection = this.rejectRequest?.(from);
          if (rejection) throw rejection;
          const matches = token => token && cursor?.length === token.length && cursor.every((byte, i) => byte === token[i]);
          const replay = matches(this.lastInput);
          if (cursor && (this.leaving || !replay && !matches(this.checkpoint))) {
            throw new ReadError(WireErrorCode.ERR_CURSOR_EXPIRED);
          }
          this.publish();
          if (!cursor) {
            this.epoch++;
            this.seq = 0;
            this.log = [];
          }
          const all = this.sorted(), rows = all.slice(from, from + size);
          if (!replay) {
            this.lastInput = this.singleUse ? undefined : cursor;
            this.checkpoint = from + size < all.length ? this.cursor(from + size) : undefined;
          }
          return new Map([[2, this.revision()], [3, tuple(this.epoch, this.seq)], [6, rows.map(row => this.row(row))],
            ...(this.checkpoint ? [[7, this.checkpoint]] : []), [10, this.coverage()]]);
        };
        let answer, error;
        try { answer = reply(); } catch (cause) { error = cause; }
        await new Promise(resolve => setTimeout(resolve, rtt / 2));
        if (!up() || error) throw error ?? new Error("Connection lost");
        this.charge(answer);
        return answer;
      } };
    this.session = gatewaySession(host, viewer, {
      active: up, retained: () => this.saved ? undefined : this.shown, saved: () => this.saved ? this.shown : undefined,
      retrying() {},
      invalidate: () => { this.shown = this.saved = undefined; },
      publish: view => {
        // A row leaves the screen only because the computer no longer listed it.
        if (this.shown) {
          const listed = new Set(this.sorted().map(({ id }) => id));
          const sent = new Set([...view.items.values()].map(({ id }) => id));
          const lost = [...this.shown.items.values()].filter(({ id, remote }) => listed.has(id) && !sent.has(id)
            && (!remote || view.owners.get(remote)?.state === "included"));
          // Pages end at a row count, so new threads can push old ones over the end.
          if (view.behind) expect(lost).toEqual([]);
          else if (view.next) expect(view.items.size).toBeGreaterThanOrEqual(Math.min(this.shown.items.size, view.depth * size));
        }
        this.saved = undefined;
        this.shown = view;
        this.published++;
        // Two rows for one thread can only come from two moments.
        expect(new Set([...view.items.values()].map(({ id }) => id)).size).toBe(view.items.size);
      },
      // The app connects again after a pause, and says Offline until then.
      fail: () => { this.failed++; this.connect(); },
    });
    void this.session.start();
  }

  /** iOS ended the app. Its next start has the rows of the list, and no place in the feed. */
  restart() {
    if (!this.shown) return this.connect();
    const { items, owners, local } = this.shown;
    this.shown = { items: new Map(items), owners, local, depth: Math.ceil(items.size / size) || 1 };
    this.saved = true;
    this.connect();
  }

  change(edit) { edit(); this.leaving ??= setTimeout(() => this.publish(), 100); }
  touch(at) { this.change(() => { this.sorted()[at % this.sorted().length].time = ++this.clock; }); }
  share(on) { if (on !== this.shares) this.change(() => { this.shares = on; }); }
  settle(at) { if (this.sorted().length > 1) this.change(() => { const gone = this.sorted()[at % this.sorted().length]; this.threads = this.threads.filter(row => row !== gone); }); }
  more() { if (this.shown?.next && !this.session.reading()) void this.session.load(this.shown.next); }
  titles() { return [...this.shown.items.values()].sort((a, b) => b.updated - a.updated || (a.id < b.id ? -1 : 1)).map(({ title }) => title); }
  async quiet() { await vi.advanceTimersByTimeAsync(15_000); }
  whole() {
    const all = this.sorted().map(({ id, time }) => id + "@" + time), titles = this.titles();
    expect(titles).toEqual(all.slice(0, titles.length));
    expect(this.shown.behind).toBeUndefined();
    expect(!!this.shown.next).toBe(titles.length < all.length);
  }
}
async function scrolled(pages) {
  const gateway = new Gateway(Math.max(4, pages));
  gateway.connect();
  await gateway.quiet();
  for (let page = 1; page < pages; page++) { gateway.more(); await gateway.quiet(); }
  gateway.whole();
  expect(gateway.shown.items.size).toBe(size * pages);
  return gateway;
}

// Count application payloads at the viewer boundary (CBOR parameters, returned
// pages and resume cursor). A timeout delivers no page. No frame or TLS costs.
async function interruption(pages, replyLost, singleUse = false) {
  const gateway = await scrolled(pages);
  gateway.singleUse = singleUse;
  gateway.restart();
  // Head, subscription and all but the last page completed. Cut either
  // before the request arrives or after the reply leaves the gateway.
  await vi.advanceTimersByTimeAsync(pages * rtt + (replyLost ? rtt / 2 : 0) + 1);
  const from = (pages - 1) * size;
  expect(gateway.reads.at(-1).from).toBe(from);
  const reconnect = async () => {
    gateway.requests = gateway.bytes = 0;
    gateway.reads = [];
    gateway.connect();
    await gateway.quiet();
    gateway.whole();
    expect(gateway.shown.items.size).toBe(size * pages);
    return [gateway.requests, gateway.bytes, gateway.reads.map(read => read.from)];
  };
  return { interrupted: await reconnect(), unchanged: await reconnect() };
}

it.each([4, 8, 16])("resumes only the missing page at depth %i after either leg is lost", async pages => {
  for (const replyLost of [false, true]) {
    const work = await interruption(pages, replyLost);
    expect(work).toEqual({ interrupted: [2, 278, [(pages - 1) * size]], unchanged: [1, 5, []] });
  }
});

it("still rebuilds on an older gateway that has spent the input cursor", async () => {
  const work = await interruption(4, true, true);
  expect(work.interrupted).toEqual([8, 1192, [9, 9, 0, 3, 6, 9]]);
});

it.each([1, 3])("resumes a replacement prefix in its new replay epoch after %i pages", async pages => {
  const gateway = await scrolled(4);
  const shown = gateway.shown;
  void gateway.session.load();
  // Drop during the subscription handshake or while requesting page four.
  await vi.advanceTimersByTimeAsync((pages === 1 ? 1 : 4) * rtt + 1);
  expect(gateway.shown).toBe(shown);
  gateway.reads = [];
  gateway.connect();
  await gateway.quiet();
  gateway.whole();
  expect(gateway.shown.items.size).toBe(4 * size);
  expect(gateway.reads.map(read => read.from)).toEqual([0, 3, 6, 9].slice(pages));
  expect(gateway.shown.epoch).not.toBe(shown.epoch);
});

it("holds a queued refresh until the gateway retry hint expires", async () => {
  const gateway = await scrolled(1);
  gateway.reads = [];
  gateway.rejectRequest = () => gateway.reads.length === 1 ? new ReadError(WireErrorCode.ERR_RATE_LIMITED, undefined, true, 5000) : undefined;
  gateway.more();
  void gateway.session.load();
  await vi.advanceTimersByTimeAsync(rtt + 4999);
  expect(gateway.reads.map(read => read.from)).toEqual([3]);
  await gateway.quiet();
  gateway.whole();
  expect(gateway.reads.map(read => read.from)).toEqual([3, 0, 3]);
});

it("keeps the prefix through an interrupted recheck while the last page times out", async () => {
  const gateway = await scrolled(4);
  gateway.restart();
  await vi.advanceTimersByTimeAsync(4 * rtt + 1);
  gateway.connect();
  await vi.advanceTimersByTimeAsync(rtt + 1);
  expect(gateway.reads.at(-1).from).toBe(9);
  gateway.rejectRequest = () => new ReadError(WireErrorCode.ERR_DEADLINE_EXCEEDED);
  void gateway.session.load();
  await vi.advanceTimersByTimeAsync(rtt);
  expect(gateway.reads.at(-1).from).toBe(0);
  gateway.rejectRequest = undefined;
  gateway.reads = [];
  gateway.connect();
  await gateway.quiet();
  gateway.whole();
  expect(gateway.shown.items.size).toBe(4 * size);
  expect(gateway.reads.map(read => read.from)).toEqual([9]);
});

it("backs off on one lost page without dropping a healthy feed or replaying its prefix", async () => {
  const gateway = await scrolled(4);
  gateway.reads = [];
  let missed = 0;
  gateway.rejectRequest = from => from === 6 && missed++ < 3
    ? new ReadError(WireErrorCode.ERR_DEADLINE_EXCEEDED, undefined, true, 1200) : undefined;
  gateway.restart();
  await vi.advanceTimersByTimeAsync(5 * rtt);
  for (let i = 0; i < 30; i++) gateway.more();
  await gateway.quiet();
  gateway.whole();
  expect(gateway.reads.map(read => read.from)).toEqual([0, 3, 6, 6, 6, 6, 9]);
  expect(gateway.failed).toBe(0);
  const attempted = gateway.reads.filter(read => read.from === 6);
  for (const [i, min] of [1200, 2000, 4000].entries()) expect(attempted[i + 1].at - attempted[i].at).toBeGreaterThanOrEqual(min);
});

it("keeps a slow gateway connected while backing off a failed first page", async () => {
  const gateway = new Gateway();
  gateway.rejectRequest = () => gateway.reads.length <= 2 ? new ReadError(WireErrorCode.ERR_OVERLOADED_BUSY) : undefined;
  gateway.connect();
  await gateway.quiet();
  gateway.whole();
  expect(gateway.failed).toBe(0);
  const [first, second, third] = gateway.reads;
  expect(second.at - first.at).toBeGreaterThanOrEqual(1000);
  expect(third.at - second.at).toBeGreaterThanOrEqual(2000);
});

it("finishes the requested range after bursts of loss without fetching confirmed rows again", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.boolean(), { minLength: 4, maxLength: 18, size: "max" }),
    fc.integer({ min: 1, max: 4 }), async (losses, pages) => {
      const gateway = await scrolled(pages);
      gateway.reads = [];
      const confirmed = [];
      gateway.rejectRequest = from => {
        if (gateway.reads.length === 1 || losses[gateway.reads.length - 2]) {
          return new ReadError(WireErrorCode.ERR_DEADLINE_EXCEEDED);
        }
        confirmed.push(from);
      };
      gateway.restart();
      // A finite outage ends, then there is enough time for every remaining
      // attempt, even if each one had reached the maximum backoff.
      await vi.advanceTimersByTimeAsync(31_000 * (losses.length + pages + 1));
      gateway.whole();
      expect(confirmed).toEqual(Array.from({ length: pages }, (_, page) => page * size));
      expect(gateway.failed).toBe(0);
    }), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

it("publishes a replayed head before a lost lower page on a retained range", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 2, max: 4 }), fc.array(fc.nat(12), { minLength: 1, maxLength: 6, size: "max" }),
    async (pages, edits) => {
      const gateway = await scrolled(pages);
      gateway.rejectRequest = from => from ? new ReadError(WireErrorCode.ERR_DEADLINE_EXCEEDED) : undefined;
      for (const edit of edits) {
        gateway.link++;
        gateway.touch(edit);
        gateway.publish();
        gateway.connect(true);
        await vi.advanceTimersByTimeAsync(2 * rtt + 1);
        expect(gateway.titles()[0]).toBe(gateway.sorted()[0].id + "@" + gateway.clock);
        expect(gateway.shown.depth).toBe(pages);
      }
      gateway.rejectRequest = undefined;
      await gateway.quiet();
      gateway.whole();
      expect(gateway.failed).toBe(0);
    }), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

it("shows each change at once with four pages on screen, and does not read them for each", async () => {
  const gateway = await scrolled(4);
  gateway.reads = [];
  gateway.published = 0;
  // A busy fleet: a change every 150 ms for thirty seconds.
  for (let i = 0; i < 200; i++) {
    gateway.touch(i * 7);
    const head = gateway.sorted().slice(0, size).map(({ id, time }) => id + "@" + time);
    await vi.advanceTimersByTimeAsync(145);
    expect(gateway.titles().slice(0, size)).toEqual(head);
    await vi.advanceTimersByTimeAsync(5);
  }
  // It was more than one for each change, and none of them came to anything.
  expect(gateway.reads.length).toBeLessThan(20);
  expect(gateway.failed).toBe(0);
  await gateway.quiet();
  gateway.whole();
  expect(gateway.shown.items.size).toBe(size * 4);
});

// Some changes leave time to read every page below before the next one.
it.each([220, 400, 1000])("reads the pages below now and then when a change comes every %i ms", async every => {
  const gateway = await scrolled(4);
  gateway.reads = [];
  for (let at = 0; at < 30_000; at += every) { gateway.touch(at); await vi.advanceTimersByTimeAsync(every); }
  // Three pages, no more often than every three seconds.
  expect(gateway.reads.length).toBeLessThanOrEqual(36);
  expect(gateway.failed).toBe(0);
  await gateway.quiet();
  gateway.whole();
});

it("goes on past the pages on screen when the end is reached while they are read again", async () => {
  const gateway = await scrolled(3);
  gateway.touch(1);
  await vi.advanceTimersByTimeAsync(140);
  gateway.touch(2);
  await vi.advanceTimersByTimeAsync(200);
  expect(gateway.shown.behind).toBe(true);
  gateway.more();
  await gateway.quiet();
  gateway.whole();
  expect(gateway.shown.items.size).toBe(size * 4);
});

it("reaches the next page on a busy computer, and shows changes while it is read", async () => {
  const gateway = await scrolled(1);
  gateway.more();
  gateway.touch(0);
  await gateway.quiet();
  gateway.whole();
  expect(gateway.shown.items.size).toBe(size * 2);
});

it("takes every row of a computer that no longer shares its threads at once, below the newest page too", async () => {
  const gateway = await scrolled(4);
  expect(gateway.shown.items.size).toBe(size * 4);
  gateway.share(false);
  await vi.advanceTimersByTimeAsync(100 + rtt / 2 + 1);
  expect([...gateway.shown.items.values()].filter(({ remote }) => remote)).toEqual([]);
  await gateway.quiet();
  gateway.whole();
});

it("does not start over for each request for a page that it is waiting to read", async () => {
  const gateway = await scrolled(1);
  gateway.more();
  gateway.reads = [];
  // A short filtered list asks for more each time it is drawn.
  for (let i = 0; i < 100; i++) { gateway.touch(i); gateway.more(); await vi.advanceTimersByTimeAsync(100); }
  expect(gateway.reads.length).toBeLessThan(15);
  await gateway.quiet();
  gateway.whole();
  expect(gateway.shown.items.size).toBe(size * 2);
});

it("comes back whole when the link drops between a change and the pages below it", async () => {
  const gateway = await scrolled(3);
  gateway.touch(5);
  gateway.connect();
  await gateway.quiet();
  gateway.whole();
  expect(gateway.shown.items.size).toBe(size * 3);
});

it("puts the current head over a saved list at once, and keeps the rest until it is read", async () => {
  const gateway = await scrolled(4);
  // Read while a change was on its way, so these rows are from two moments. They are saved like any others.
  gateway.touch(6);
  await vi.advanceTimersByTimeAsync(140);
  expect(gateway.shown.behind).toBe(true);
  gateway.session = undefined;
  gateway.restart();
  const saved = gateway.shown.items.size;
  gateway.published = 0;
  for (let i = 0; i < 100; i++) {
    gateway.touch(i * 5);
    await vi.advanceTimersByTimeAsync(150);
    expect(gateway.shown.items.size).toBeGreaterThanOrEqual(saved);
    // It is current after a page and the start of the feed, however busy the computer is.
    if (i > 1) expect(gateway.titles().slice(0, size)).toEqual(gateway.sorted().slice(0, size).map(({ id, time }) => id + "@" + time));
  }
  expect(gateway.failed).toBe(0);
  gateway.settle(9);
  await gateway.quiet();
  gateway.whole();
  expect(gateway.shown.items.size).toBe(size * 4);
});

const step = fc.oneof(
  { weight: 5, arbitrary: fc.record({ touch: fc.nat(12) }) },
  { weight: 1, arbitrary: fc.record({ settle: fc.nat(12) }) },
  { weight: 1, arbitrary: fc.record({ share: fc.boolean() }) },
  { weight: 2, arbitrary: fc.constant({ more: true }) },
  { weight: 1, arbitrary: fc.constant({ refresh: true }) },
  { weight: 1, arbitrary: fc.constant({ drop: true }) },
  { weight: 1, arbitrary: fc.constant({ restart: true }) },
  { weight: 4, arbitrary: fc.record({ wait: fc.constantFrom(1, 20, 45, 70, 200, 1200, 11_000) }) },
);
it("lists what the computer has, in any order of changes, reads, scrolling and lost links", () =>
  fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 4 }), fc.array(step, { maxLength: 30, size: "max" }), async (pages, steps) => {
    const gateway = await scrolled(pages);
    for (const { touch, settle, share, more, refresh, drop, restart, wait } of steps) {
      if (touch !== undefined) gateway.touch(touch);
      else if (settle !== undefined) gateway.settle(settle);
      else if (share !== undefined) gateway.share(share);
      else if (more) gateway.more();
      else if (refresh) void gateway.session.load();
      else if (drop) gateway.connect();
      else if (restart) gateway.restart();
      else if (wait) await vi.advanceTimersByTimeAsync(wait);
    }
    await gateway.quiet();
    await gateway.quiet();
    gateway.whole();
    // Changes alone never cost the link.
    expect(gateway.failed).toBe(0);
  }), { numRuns: Number(process.env.MBT_RUNS) || 20 }));
