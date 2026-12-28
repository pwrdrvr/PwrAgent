import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { InboxReads } from "../apps/ios/inbox-reads";
import { ReadError } from "../packages/federation/relay/viewer";
import { WireErrorCode } from "../packages/shared/src/contracts/pwf3";
import { encodeInboxReply } from "../packages/shared/src/contracts/pwf3-registry";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const owners = ["a", "b", "c", "d", "e", "f"], projects = ["one", "two"], pageSize = 2;
const text = bytes => Buffer.from(bytes).toString("hex");

/** What each computer holds, and what the phone was last told about it. */
class Fleet {
  machines = new Map(owners.map(id => [id, { id, items: new Map(), state: "live", session: {}, revision: undefined }]));
  pending = [];
  active = true;
  asked = 0;
  peak = 0;
  now = 100;
  made = 0;
  stop = new AbortController();
  reads = new InboxReads(() => {}, this.stop.signal);

  revision({ items }) {
    // Equal contents have equal revisions, as on the owner.
    const bytes = new Uint8Array(8);
    [...items.keys()].sort().join().split("").forEach((char, i) => { bytes[i % 8] = (bytes[i % 8] * 31 + char.charCodeAt(0) + i) & 255; });
    return bytes;
  }

  reply(machine, call) {
    const oldest = call.get(2) === true, wanted = call.get(3), after = call.get(4), limit = Number(call.get(5) ?? pageSize);
    const sign = oldest ? 1 : -1, all = [...machine.items.values()];
    const order = (x, y) => sign * (x.openedAtMs - y.openedAtMs) || (x.key < y.key ? -1 : x.key > y.key ? 1 : 0);
    const rows = all.filter(({ project }) => !wanted || wanted.includes(project)).sort(order)
      .filter(row => !after || order(row, { openedAtMs: Number(after.get(1)), key: after.get(2) }) > 0);
    const items = rows.slice(0, limit), last = items.at(-1);
    return encodeInboxReply("list", {
      items, ...(rows.length > items.length && { next: { openedAtMs: last.openedAtMs, key: last.key } }),
      total: rows.length, revision: this.revision(machine),
      projects: projects.flatMap(label => {
        const count = all.filter(({ project }) => project === label + machine.id).length;
        return count ? [{ key: label + machine.id, label, repositoryKeys: ["github.com/org/" + label], count }] : [];
      }),
    });
  }

  follow() {
    this.reads.follow([...this.machines.values()].map(machine => ({
      id: machine.id, host: {}, name: machine.id, writable: true, state: machine.state, session: machine.session, revision: machine.revision,
      read: call => new Promise((resolve, reject) => {
        expect(this.active).toBe(true);
        this.asked++;
        machine.asked = (machine.asked ?? 0) + 1;
        this.pending.push({ machine, resolve, reject, reply: this.reply(machine, call) });
        this.peak = Math.max(this.peak, this.pending.length);
      }),
    })), this.active);
  }

  announce(machine) { machine.revision = text(this.revision(machine)); }
  open(id, time, project) {
    const key = id + this.made++;
    this.machines.get(id).items.set(key, { key, kind: "todo", label: "To-do", title: key, openedAtMs: time, backend: "codex", threadId: "t", project: project + id });
  }

  expected() {
    const sign = this.reads.sort === "oldest" ? 1 : -1, label = this.reads.project?.label;
    return [...this.machines.values()].flatMap(({ id, items }) => [...items.values()].map(item => ({ owner: id, ...item })))
      .filter(({ owner, project }) => !label || project === label + owner)
      .sort((x, y) => sign * (x.openedAtMs - y.openedAtMs) || (x.owner < y.owner ? -1 : x.owner > y.owner ? 1 : x.key < y.key ? -1 : 1))
      .map(({ key }) => key);
  }

  check() {
    const { items, coverage } = this.reads.view(), sign = this.reads.sort === "oldest" ? 1 : -1;
    expect(new Set(items.map(({ key }) => key)).size).toBe(items.length);
    for (let i = 1; i < items.length; i++) expect(sign * (items[i].openedAt - items[i - 1].openedAt)).toBeGreaterThanOrEqual(0);
    expect(this.peak).toBeLessThanOrEqual(5); // Four refreshes, and one page the person asked for.
    // Every computer is accounted for, and one that is away never looks current.
    expect(coverage.map(({ route }) => route.id)).toEqual(owners);
    for (const { route, state } of coverage) if (this.machines.get(route.id).state !== "live") expect(state).not.toBe("current");
    const refused = new Set(coverage.filter(({ state }) => state === "denied").map(({ route }) => route.id));
    for (const { route, stale } of items) {
      const { state } = this.machines.get(route.id);
      // What a refused computer said before does not stay on the phone.
      expect(refused.has(route.id)).toBe(false);
      if (state === "offline") expect(stale).toBe(true);
    }
  }

  async run(op) {
    const machine = op.id && this.machines.get(op.id);
    if (op.type === "open") this.open(op.id, op.time, op.project);
    if (op.type === "close") machine.items.delete([...machine.items.keys()][op.index]);
    if (op.type === "announce") { this.announce(machine); this.follow(); }
    if (op.type === "link") { machine.state = op.state; machine.session = {}; this.follow(); }
    if (op.type === "order") this.reads.setOrder(op.order);
    if (op.type === "project") this.reads.setProject(this.reads.groups()[op.index]);
    if (op.type === "more") void this.reads.more();
    if (op.type === "screen") { this.active = op.on; this.follow(); }
    if (op.type === "answer" && this.pending.length) {
      const [read] = this.pending.splice(op.index % this.pending.length, 1);
      if (op.how === "reply") read.resolve(read.reply);
      else read.reject(op.how === "denied" ? new ReadError(WireErrorCode.ERR_SCOPE_DENIED, "no") : new Error("lost"));
    }
    if (op.type === "sync") { this.announce(machine); this.follow(); }
    if (op.type === "rest" || op.type === "sync") for (let i = 0; i < 4; i++) {
      for (const read of this.pending.splice(0)) read.resolve(read.reply);
      await vi.advanceTimersByTimeAsync(1000);
    }
    await vi.advanceTimersByTimeAsync(op.type === "wait" ? op.ms : 0);
    this.check();
  }

  /** Every link is up and the phone was told everything. Nothing else happens. */
  async settle() {
    this.active = true;
    // A refusal stands until the session or the inbox changes.
    const refused = new Set(this.reads.view().coverage.filter(({ state }) => state === "denied").map(({ route }) => route.id));
    for (const machine of this.machines.values()) {
      if (machine.state !== "live" || refused.has(machine.id)) { machine.state = "live"; machine.session = {}; }
      this.announce(machine);
    }
    this.follow();
    const drain = async () => {
      for (let i = 0; i < 40; i++) {
        for (const read of this.pending.splice(0)) read.resolve(read.reply);
        await vi.advanceTimersByTimeAsync(10_000);
      }
    };
    await drain();
    for (let i = 0; i < 40 && this.reads.view().more; i++) {
      void this.reads.more();
      for (let page = 0; page < 9; page++) {
        for (const read of this.pending.splice(0)) read.resolve(read.reply);
        await vi.advanceTimersByTimeAsync(0);
      }
    }
    await drain();
  }
}

// Most changes land on one computer, so its pages and its changes interleave.
const id = fc.oneof({ weight: 6, arbitrary: fc.constant("a") }, { weight: 1, arbitrary: fc.constantFrom(...owners) }), index = fc.nat(5);
const operation = fc.oneof(
  { weight: 5, arbitrary: fc.record({ type: fc.constant("open"), id, time: fc.integer({ min: 1, max: 6 }), project: fc.constantFrom(...projects) }) },
  { weight: 2, arbitrary: fc.record({ type: fc.constant("close"), id, index }) },
  { weight: 4, arbitrary: fc.record({ type: fc.constant("announce"), id }) },
  { weight: 1, arbitrary: fc.record({ type: fc.constant("link"), id, state: fc.constantFrom("live", "offline", "denied", "connecting") }) },
  { weight: 1, arbitrary: fc.record({ type: fc.constant("order"), order: fc.constantFrom("newest", "oldest") }) },
  { weight: 1, arbitrary: fc.record({ type: fc.constant("project"), index: fc.nat(2) }) },
  { weight: 4, arbitrary: fc.record({ type: fc.constant("more") }) },
  { weight: 1, arbitrary: fc.record({ type: fc.constant("screen"), on: fc.boolean() }) },
  { weight: 8, arbitrary: fc.record({ type: fc.constant("answer"), index, how: fc.constantFrom("reply", "reply", "reply", "failed", "denied") }) },
  // Everything asked for so far arrives.
  { weight: 2, arbitrary: fc.record({ type: fc.constant("rest") }) },
  { weight: 3, arbitrary: fc.record({ type: fc.constant("sync"), id }) },
  { weight: 2, arbitrary: fc.record({ type: fc.constant("wait"), ms: fc.constantFrom(500, 1000, 31_000) }) },
);

async function converges(operations) {
  const fleet = new Fleet();
  fleet.follow();
  try {
    for (const op of operations) await fleet.run(op);
    await fleet.settle();
    fleet.check();
    const { items, coverage, more } = fleet.reads.view();
    expect(items.map(({ key }) => key)).toEqual(fleet.expected());
    expect(more).toBe(false);
    expect(coverage.every(({ state }) => state === "current")).toBe(true);
    // A list that is right asks for nothing more.
    const { asked } = fleet;
    fleet.follow();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(fleet.asked).toBe(asked);
  } finally {
    fleet.stop.abort();
  }
}

const runs = Number(process.env.PWRAGENT_INBOX_RUNS ?? 12);
it("shows exactly what waits on every computer once they answer, in any order of changes, faults and pages", () =>
  fc.assert(fc.asyncProperty(fc.array(operation, { maxLength: 30 }), converges), { numRuns: runs }), 60_000);

const opened = (time, id = "a", project = "one") => ({ type: "open", id, time, project });
const told = { type: "announce", id: "a" }, more = { type: "more" }, rest = { type: "rest" };
it("reads again when an item opens above the pages while the next one loads", () =>
  converges([opened(1), opened(2), opened(3), told, rest, opened(6), more, rest]));

it("reads again when an item opens above a longer list that is being refreshed", () =>
  converges([opened(1), opened(2), opened(3), opened(4), { type: "sync", id: "a" }, more, rest,
    opened(5), told, { type: "wait", ms: 1000 }, opened(6), { type: "answer", index: 0, how: "reply" }, rest]));

it("marks the items of a computer that went away as old", () =>
  converges([opened(1), { type: "sync", id: "a" }, { type: "link", id: "a", state: "offline" }]));

it("drops the items of a computer that refuses the next read", () =>
  converges([opened(1), { type: "sync", id: "a" }, rest, opened(2), told, { type: "wait", ms: 1000 }, { type: "answer", index: 0, how: "denied" }]));

it("drops an item that opened and closed between two announcements", () =>
  converges([{ type: "sync", id: "a" }, opened(1), { type: "order", order: "oldest" }, { type: "close", id: "a", index: 0 }]));

it("keeps a refresh that waits for its turn when the next page is read first", async () => {
  const fleet = new Fleet();
  for (const time of [1, 2, 3]) fleet.open("a", time, "one");
  await fleet.run({ type: "sync", id: "a" });
  await fleet.run(rest);
  // Four other computers take every place, and then this one is asked again.
  for (const id of ["b", "c", "d", "e"]) { fleet.open(id, 1, "one"); fleet.announce(fleet.machines.get(id)); }
  fleet.follow();
  expect(fleet.pending.map(({ machine }) => machine.id)).toEqual(["b", "c", "d", "e"]);
  const machine = fleet.machines.get("a"), before = machine.asked;
  fleet.reads.refresh("a");
  void fleet.reads.more();
  expect(machine.asked).toBe(before + 1);
  await fleet.run(rest);
  await fleet.run(rest);
  // Both of its pages, again from the top.
  expect(machine.asked).toBe(before + 3);
  fleet.stop.abort();
});

it.each([16, 32, 64])("reads each of %i computers once, then only the one that changed", async count => {
  const ids = Array.from({ length: count }, (_, i) => "m" + String(i).padStart(2, "0")), asked = [];
  const revisions = new Map(ids.map(id => [id, "00".repeat(8)]));
  let pending = [], peak = 0;
  const stop = new AbortController(), reads = new InboxReads(() => {}, stop.signal), session = {};
  const follow = () => reads.follow(ids.map(id => ({ id, host: {}, name: id, writable: true, state: "live", session, revision: revisions.get(id),
    read: () => new Promise(resolve => {
      asked.push(id);
      peak = Math.max(peak, pending.push(() => resolve(encodeInboxReply("list", { total: 64, revision: Uint8Array.from(Buffer.from(revisions.get(id), "hex")), projects: [],
        items: Array.from({ length: 50 }, (_, i) => ({ key: id + "-" + String(i).padStart(3, "0"), kind: "todo", label: "To-do", title: "Item", openedAtMs: 1000 - i, backend: "codex", threadId: "t" })),
        next: { openedAtMs: 951, key: id + "-049" } }))));
    }) })), true);
  const drain = async () => {
    while (pending.length) {
      const batch = pending;
      pending = [];
      for (const answer of batch) answer();
      await vi.advanceTimersByTimeAsync(0);
    }
  };
  follow();
  await drain();
  expect([...asked].sort()).toEqual(ids);
  expect(peak).toBeLessThanOrEqual(4);
  // The whole first page of every computer is in one order.
  expect(reads.view().items.length).toBe(49 * count + 1);
  // Any number of dashboard updates that move no inbox reads nothing.
  asked.length = 0;
  for (let i = 0; i < 100; i++) follow();
  await vi.advanceTimersByTimeAsync(600_000);
  expect(asked).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
  // A burst of changes on one computer is one read, and one more after it.
  for (let i = 1; i <= 100; i++) { revisions.set("m07", String(i).padStart(2, "0").slice(-2).repeat(8)); follow(); }
  await drain();
  await vi.advanceTimersByTimeAsync(1000);
  await drain();
  expect(new Set(asked)).toEqual(new Set(["m07"]));
  expect(asked.length).toBeLessThanOrEqual(2);
  stop.abort();
});

it("ignores a pending list on an old session, even at the same dashboard revision", async () => {
  const fleet = new Fleet();
  const machine = fleet.machines.get("a");
  fleet.announce(machine);
  fleet.open("a", 1, "one");
  fleet.follow();
  machine.session = {};
  machine.items.clear();
  fleet.follow();
  const index = fleet.pending.findIndex(read => read.machine === machine);
  expect(index).toBeGreaterThanOrEqual(0);
  await fleet.run({ type: "answer", index, how: "reply" });
  expect(fleet.reads.view().items.filter(item => item.owner === "a")).toEqual([]);
  await fleet.run(rest);
  expect(machine.asked).toBe(2);
  fleet.stop.abort();
});
