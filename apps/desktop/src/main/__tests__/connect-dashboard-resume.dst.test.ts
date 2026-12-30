import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import { Pwf3CollectionId as Id, Pwf3FrameType, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { CORE_NATIVE, PeerRole, dashboardChange, eventBatch } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { decodeCollectionResponse } from "@pwragent/federation/pwf3/budget-encoder";
import { failure } from "@pwragent/federation/pwf3/cbor";
import { decodeWireError, type Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { ConnectBridge } from "@pwragent/federation/pwf3-transport/connect-bridge";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { fields, type Session } from "@pwragent/federation/pwf3-transport/session";
import { eventFields, eventFrame, openParams } from "@pwragent/federation/pwf3-transport/subscriptions";
import { ConnectReads } from "../federation/connect-reads";
import { DashboardHistory } from "../federation/connect-dashboard-history";
import type { DashboardGateway } from "../federation/connect-dashboard";
import { dstRunCount } from "./helpers/dst-kit";

const { SUB_OPEN, SUB_ACK, EVENT_BATCH, SUB_RESET } = Pwf3FrameType.EventStream;
afterEach(() => vi.useRealTimers());

function model(owners: DashboardGateway["owners"] = () => new Map(), options: Partial<DashboardGateway> = {}) {
  vi.useFakeTimers();
  let version = 0;
  const index = vi.fn(async (_signal?: AbortSignal) => ({ directories: [], threads: Array.from({ length: 51 }, (_, n) => ({
    id: String(n), source: "codex" as const, title: "x".repeat(120) + (n ? n : "new-" + version),
    titleSource: "explicit" as const, inbox: { inInbox: false as const }, updatedAt: 100 - n, linkedDirectories: [],
  })) }));
  const reads = new ConnectReads({
    index, canonicalReview: async () => undefined, read: async () => ({}),
    gateway: { local: () => "gateway", owners, ...options },
  });
  function connect(peer = "device-a", receiveScopes = 3n) {
    const life = new AbortController();
    const replies: Pwf3Frame[] = [];
    const send = (frame: Pwf3Frame) => { replies.push(frame); };
    const phone = {
      peer, localId: "gateway", signal: life.signal, send, sendStream: async (frame: Pwf3Frame) => send(frame),
      refresh() {}, role: PeerRole.owner, peerRole: PeerRole.client, authenticatedConnectIngress: true,
      features: CORE_NATIVE, profiles: new Map([[1, 3], [13, 2]]), receiveScopes,
    } as unknown as Session;
    return {
      replies, phone, close: () => { life.abort(); reads.closed(phone); },
      async read(cursor?: Uint8Array, limit = 50) {
        const params = tuple(Id.THREAD_LIST, tuple("gateway", "summary"), cursor, limit);
        await reads.handle({ lane: 2, streamId: 1, frameType: 1, flags: 0,
          payload: fields("collection.read", 10000, params) }, life.signal, phone);
        const reply = replies.pop()!;
        if (reply.frameType === 3) {
          const error = decodeWireError(reply.payload);
          if (error.ok) throw Object.assign(new Error("Missing head"), { code: error.value.code });
        }
        const response = decodeCollectionResponse(reply.payload.subarray(2));
        if (!response.ok || response.value.kind !== "Page") throw new Error("Missing head");
        const page = response.value;
        return { page, epoch: page.resume_epoch!, seq: page.resume_seq };
      },
      async open({ epoch, seq }: { epoch: bigint; seq: bigint }, signal = life.signal, subId = 1) {
        const frame = eventFrame(SUB_OPEN, openParams({ subId, topic: "dashboard",
          scope: { kind: "gateway", projection: "summary" }, resume: { epoch, seq } }));
        await reads.handle(frame, signal, phone);
        await vi.advanceTimersByTimeAsync(0);
        return replies.map(reply => reply.frameType);
      },
    };
  }
  return { connect, reads, index, change: () => { version++; reads.invalidate(); } };
}

function remotePage(size = 0, visit = () => {}) {
  const items = Array.from({ length: size }, (_, n) => {
    const row = tuple(String(n), undefined, undefined, "Thread", undefined, 1, undefined, size - n)
      .set(17, "codex").set(18, "recent").set(19, false);
    const get = row.get.bind(row);
    row.get = field => {
      if (field === 8) visit();
      return get(field);
    };
    return row;
  });
  return { ok: true as const, value: {
    kind: "Page" as const, collection_rev: Buffer.alloc(32), range_rev: Buffer.alloc(32), resume_seq: 0n,
    baseline_token: Buffer.alloc(16), items, metadata: tuple("complete"),
  } };
}

it("waits for a busy reader without polling each dirty phone's grant", async () => {
  const m = model();
  const first = m.connect();
  const head = await first.read();
  await first.open(head);
  const refresh = vi.spyOn(first.phone, "refresh");
  const slow = Promise.withResolvers<Awaited<ReturnType<typeof m.index>>>();
  m.index.mockImplementationOnce(() => slow.promise);
  const other = m.connect("device-b").read();
  m.change();
  refresh.mockClear();
  await vi.advanceTimersByTimeAsync(2000);
  const attempts = refresh.mock.calls.length;
  slow.resolve(await m.index());
  await other;
  await vi.advanceTimersByTimeAsync(200);
  expect(first.replies.map(frame => frame.frameType)).toEqual([SUB_ACK, EVENT_BATCH]);
  expect(attempts).toBeLessThanOrEqual(1);
  m.reads.dispose();
});

it("publishes changes to a single-page dashboard without a continuation", async () => {
  const m = model();
  const snapshot = m.index.getMockImplementation()!;
  m.index.mockImplementation(async signal => {
    const value = await snapshot(signal);
    return { ...value, threads: value.threads.slice(0, 2) };
  });
  const phone = m.connect();
  const initial = await phone.read();
  expect(initial.page.next_cursor).toBeUndefined();
  await phone.open(initial);
  m.change();
  await vi.advanceTimersByTimeAsync(200);
  expect(phone.replies.map(frame => frame.frameType)).toEqual([SUB_ACK, EVENT_BATCH]);
  const batch = decodeValue(eventBatch(dashboardChange), eventFields(phone.replies[1]!));
  expect(batch.events[0]).not.toHaveProperty("nextCursor");
  m.reads.dispose();
});

it("reauthorizes before replay after a subscription closes on a still-connected phone", async () => {
  let allowed = true;
  const remote = async () => allowed ? remotePage(1) : failure(E.ERR_SCOPE_DENIED);
  const m = model(() => new Map([["owner", remote]]));
  const phone = m.connect();
  const initial = await phone.read();
  const subscription = new AbortController();
  expect(await phone.open(initial, subscription.signal)).toEqual([SUB_ACK]);
  m.change();
  await vi.advanceTimersByTimeAsync(200);
  expect(phone.replies.at(-1)?.frameType).toBe(EVENT_BATCH);
  subscription.abort();
  phone.replies.length = 0;
  allowed = false;
  expect(await phone.open(initial, phone.phone.signal, 2)).toEqual([SUB_RESET]);
  expect(eventFields(phone.replies[0]!).get(3)).toBe(E.ERR_SCOPE_DENIED);
  m.reads.dispose();
});

it("stops the last subscription's outstanding refresh without closing the phone", async () => {
  const m = model();
  const phone = m.connect();
  const initial = await phone.read();
  const subscription = new AbortController();
  await phone.open(initial, subscription.signal);
  const slow = Promise.withResolvers<Awaited<ReturnType<typeof m.index>>>();
  m.index.mockImplementationOnce(() => slow.promise);
  m.change();
  await vi.advanceTimersByTimeAsync(200);
  const signal = m.index.mock.calls.at(-1)![0]!;
  subscription.abort();
  slow.resolve(await m.index());
  expect(phone.replies.map(frame => frame.frameType)).toEqual([SUB_ACK]);
  expect(signal.aborted).toBe(true);
  expect(phone.phone.signal.aborted).toBe(false);
  m.reads.dispose();
});

it("checks every owner revision but does no row ranking on unchanged invalidations", async () => {
  let visits = 0;
  const page = remotePage(8, () => visits++);
  const owner = vi.fn(async () => page);
  const m = model(() => new Map([["a", owner], ["b", owner]]));
  const phone = m.connect();
  const initial = await phone.read();
  expect(visits).toBeGreaterThan(0);
  visits = 0;
  await phone.open(initial);
  for (let n = 0; n < 10; n++) m.reads.invalidateRemote("a");
  await vi.advanceTimersByTimeAsync(200);
  expect(owner).toHaveBeenCalledTimes(4);
  expect(phone.replies.map(frame => frame.frameType)).toEqual([SUB_ACK]);
  expect(visits).toBe(0);
  m.reads.dispose();
});

it("numbers coalesced membership changes once and resumes only after the applied cursor", async () => {
  const m = model();
  const first = m.connect();
  const initial = await first.read();
  expect(await first.open(initial)).toEqual([SUB_ACK]);
  for (let i = 0; i < 100; i++) m.change();
  await vi.advanceTimersByTimeAsync(500);
  expect(m.index).toHaveBeenCalledTimes(2);
  expect(first.replies.map(reply => reply.frameType)).toEqual([SUB_ACK, EVENT_BATCH]);
  const batch = decodeValue(eventBatch(dashboardChange), eventFields(first.replies[1]!));
  expect(batch).toMatchObject({ epoch: initial.epoch, baseSeq: 0n, newSeq: 1n });
  expect(batch.events[0]!.order).toHaveLength(50);
  expect(batch.events[0]!.upserts.map(i => i.summary.threadId)).toEqual(["0"]);
  first.close();
  const replay = m.connect();
  expect(await replay.open(initial)).toEqual([SUB_ACK, EVENT_BATCH]);
  expect(replay.replies[1]!.payload).toEqual(first.replies[1]!.payload);
  replay.close();
  const current = m.connect();
  expect(await current.open({ epoch: initial.epoch, seq: 1n })).toEqual([SUB_ACK]);
  expect(m.index).toHaveBeenCalledTimes(2);
  expect((await current.read(batch.events[0]!.nextCursor)).page.items).toHaveLength(1);
  current.close();
});

it("fences the disconnect timer on reattach and resets on expiry even with an unchanged head", async () => {
  const m = model();
  const first = m.connect();
  const initial = await first.read();
  first.close();
  await vi.advanceTimersByTimeAsync(89999);
  const second = m.connect();
  expect(await second.open(initial)).toEqual([SUB_ACK]);
  await vi.advanceTimersByTimeAsync(1);
  second.close();
  const third = m.connect();
  expect(await third.open(initial)).toEqual([SUB_ACK]);
  third.close();
  await vi.advanceTimersByTimeAsync(90000);
  const expired = m.connect();
  expect(await expired.open(initial)).toEqual([SUB_RESET]);
  expect(eventFields(expired.replies[0]!).get(3)).toBe(E.ERR_CURSOR_EXPIRED);
  expect((await expired.read()).epoch).not.toBe(initial.epoch);
  expired.close();
});

it.each([25, 50])("recovers a processed page after detach with limit %i, including the terminal page", async limit => {
  const m = model();
  const phone = m.connect();
  const head = await phone.read(undefined, limit);
  await phone.open(head);
  const cursor = head.page.next_cursor!;
  const lost = await phone.read(cursor, limit);
  phone.close();
  // A second break can lose the retry request itself.
  const retry = m.connect();
  expect(await retry.open(head)).toEqual([SUB_ACK]);
  retry.close();
  const again = m.connect();
  expect(await again.open(head)).toEqual([SUB_ACK]);
  await expect(again.read(cursor, limit - 1)).rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
  for (let i = 0; i < 2; i++) {
    const { page } = await again.read(cursor, limit);
    expect(page.items).toEqual(lost.page.items);
    expect(page.next_cursor).toEqual(lost.page.next_cursor);
  }
  if (limit === 25) {
    const last = await again.read(lost.page.next_cursor!, limit);
    expect(last.page.items).toHaveLength(1);
    expect(last.page.next_cursor).toBeUndefined();
    await expect(again.read(cursor, limit)).rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
  } else expect(lost.page.next_cursor).toBeUndefined();
  m.reads.dispose();
});

it("replays the same owner cursors and merge offsets across a short owner page", async () => {
  const inputs: (number | undefined)[] = [];
  const readers: NonNullable<ReturnType<DashboardGateway["owners"]>> = new Map();
  readers.set("alpha", async (_phone, _limit, cursor) => {
    inputs.push(cursor?.[0]);
    const n = cursor?.[0] ?? 0;
    const result = remotePage(1);
    result.value.items[0]!.set(1, "remote-" + n).set(8, 101 - 2 * n);
    return { ok: true, value: { ...result.value, next_cursor: n < 2 ? Buffer.from([n + 1]) : undefined } };
  });
  const m = model(() => new Map(readers));
  const phone = m.connect();
  const head = await phone.read();
  const lost = await phone.read(head.page.next_cursor);
  const repeated = await phone.read(head.page.next_cursor);
  expect(repeated.page.items).toEqual(lost.page.items);
  expect(repeated.page.next_cursor).toEqual(lost.page.next_cursor);
  const next = await phone.read(lost.page.next_cursor);
  expect(inputs).toEqual([undefined, 1, 1, 2]);
  expect(next.page.items[0] instanceof Map && next.page.items[0].get(1)).toBe("gateway");
  m.reads.dispose();
});

it("never extends the input cursor lifetime or lends it to a different device", async () => {
  const m = model();
  const phone = m.connect();
  const head = await phone.read(undefined, 20);
  const cursor = head.page.next_cursor!;
  await vi.advanceTimersByTimeAsync(85000);
  const lost = await phone.read(cursor, 20);
  const other = m.connect("device-b");
  await other.read(undefined, 20);
  await expect(other.read(cursor, 20)).rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
  await vi.advanceTimersByTimeAsync(4999);
  expect((await phone.read(cursor, 20)).page.next_cursor).toEqual(lost.page.next_cursor);
  await vi.advanceTimersByTimeAsync(1);
  await expect(phone.read(cursor, 20)).rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
  // The owner stops at its own 50-row boundary.
  const boundary = await phone.read(lost.page.next_cursor, 20);
  expect(boundary.page.items).toHaveLength(10);
  expect((await phone.read(boundary.page.next_cursor, 20)).page.items).toHaveLength(1);
  m.reads.dispose();
});

it("checks a lost page against the live owner revision before returning it", async () => {
  let revision = 0;
  const owner = vi.fn(async () => {
    const result = remotePage(1);
    result.value.collection_rev.fill(revision);
    return result;
  });
  const m = model(() => new Map([["alpha", owner]]));
  const phone = m.connect();
  const head = await phone.read();
  await phone.read(head.page.next_cursor);
  revision++;
  await expect(phone.read(head.page.next_cursor)).rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
  expect(owner).toHaveBeenCalledTimes(3);
  m.reads.dispose();
});

it("delivers the ordered suffix once across generated lost requests, lost replies and reconnects", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.constantFrom("request", "reply", "deliver"), { minLength: 1, maxLength: 6, size: "max" }),
    async steps => {
      const m = model();
      let phone = m.connect();
      try {
        const head = await phone.read(undefined, 10);
        await phone.open(head);
        let cursor = head.page.next_cursor;
        const rows = [...head.page.items];
        // Process the first request, drop its reply, then eventually allow
        // five successful reads to drain the remaining 41 rows.
        for (const step of ["reply", ...steps, ...Array<string>(5).fill("deliver")]) {
          if (!cursor) break;
          if (step === "deliver") {
            const { page } = await phone.read(cursor, 10);
            rows.push(...page.items);
            cursor = page.next_cursor;
          } else {
            if (step === "reply") await phone.read(cursor, 10);
            phone.close();
            phone = m.connect();
            expect(await phone.open(head)).toEqual([SUB_ACK]);
          }
        }
        expect(cursor).toBeUndefined();
        expect(rows.map(row => row instanceof Map && row.get(2).get(1))).toEqual(Array.from({ length: 51 }, (_, i) => String(i)));
      } finally {
        m.reads.dispose();
      }
    },
  ), { numRuns: dstRunCount(5) });
});

it("does no detached reads and rejects cross-device, future and changed-grant cursors", async () => {
  const m = model();
  const first = m.connect();
  const initial = await first.read();
  first.close();
  m.change();
  await vi.advanceTimersByTimeAsync(5000);
  expect(m.index).toHaveBeenCalledTimes(1);
  expect(await m.connect("device-b").open(initial)).toEqual([SUB_RESET]);
  const warm = m.connect();
  expect(await warm.open(initial)).toEqual([SUB_ACK, EVENT_BATCH]);
  warm.close();
  const future = m.connect();
  expect(await future.open({ epoch: initial.epoch, seq: 2n })).toEqual([SUB_RESET]);
  future.close();
  expect(await m.connect("device-a", 7n).open(initial)).toEqual([SUB_RESET]);
});

it("revalidates every contributor but reloads only the changed owner after a disconnect", async () => {
  const readers: NonNullable<ReturnType<DashboardGateway["owners"]>> = new Map();
  const versions = [0, 0, 0, 0, 0];
  const loads: number[] = [];
  const checks: number[] = [];
  for (const i of versions.keys()) {
    readers.set("owner-" + i, async (_phone, _limit, _cursor, _signal, known) => {
      checks.push(i);
      const revision = Buffer.alloc(32, versions[i]!);
      if (known && revision.equals(known)) return { ok: true, value: {
        kind: "Unchanged", collection_rev: revision, resume_seq: 0n, metadata: tuple("complete"),
      } };
      loads.push(i);
      const page = remotePage(1);
      page.value.collection_rev = revision;
      page.value.items[0]!.set(8, 150 + versions[i]!).set(4, "Version " + versions[i]);
      return page;
    });
  }
  const m = model(() => readers);
  const first = m.connect();
  const initial = await first.read();
  first.close();
  expect(loads).toHaveLength(5);
  loads.length = checks.length = 0;
  versions[3] = 1;
  const next = m.connect();
  expect(await next.open(initial)).toEqual([SUB_ACK, EVENT_BATCH]);
  expect(checks.sort()).toEqual([0, 1, 2, 3, 4]);
  expect(loads).toEqual([3]);
  const batch = decodeValue(eventBatch(dashboardChange), eventFields(next.replies[1]!));
  expect(batch.events[0]!.upserts).toMatchObject([{ owner: "owner-3", summary: { title: "Version 1" } }]);
  expect(batch.events[0]!.order.slice(0, 5).map(k => k.owner)).toEqual(["owner-3", "owner-0", "owner-1", "owner-2", "owner-4"]);
  next.close();
  loads.length = checks.length = 0;
  const current = m.connect();
  expect(await current.open({ epoch: initial.epoch, seq: 1n })).toEqual([SUB_ACK]);
  expect(checks).toHaveLength(5);
  expect(loads).toEqual([]);
  m.reads.dispose();
});

it("holds independent navigation demand for contributing owners until the last subscriber leaves", async () => {
  const demand = new Map<string, readonly string[]>();
  const page = remotePage(1);
  page.value.items[0]!.set(8, 200);
  const owners: NonNullable<ReturnType<DashboardGateway["owners"]>> = new Map();
  owners.set("owner", async () => page);
  owners.set("refused", async () => failure(E.ERR_SCOPE_DENIED));
  const m = model(() => new Map(owners), {
    setEventSubscriptions(id, subscriptions) {
      for (const entry of subscriptions) {
        expect(entry.eventClasses).toEqual(["navigation", "todo_feed"]);
        expect(entry.threadSelection).toEqual({ kind: "all" });
      }
      if (subscriptions.length) demand.set(id, subscriptions.map(entry => entry.sourceInstanceId));
      else demand.delete(id);
    },
  });
  const first = m.connect();
  const subscription = new AbortController();
  const initial = await first.read();
  expect(await first.open(initial, subscription.signal)).toEqual([SUB_ACK]);
  expect([...demand.values()]).toEqual([["owner"]]);
  const other = m.connect("device-b");
  expect(await other.open(await other.read())).toEqual([SUB_ACK]);
  subscription.abort();
  expect([...demand.values()]).toEqual([["owner"]]);
  await vi.advanceTimersByTimeAsync(200);
  expect(other.replies).toHaveLength(1);
  page.value.collection_rev[0] = 1;
  page.value.items[0]!.set(4, "Changed");
  if ([...demand.values()].some(ids => ids.includes("owner"))) m.reads.invalidateRemote("owner");
  await vi.advanceTimersByTimeAsync(200);
  expect(other.replies.map(frame => frame.frameType)).toEqual([SUB_ACK, EVENT_BATCH]);
  const batch = decodeValue(eventBatch(dashboardChange), eventFields(other.replies[1]!));
  expect(batch.events[0]!.upserts[0]!.summary.title).toBe("Changed");
  other.close();
  expect(demand.size).toBe(0);
  m.reads.dispose();
});

it("does not send a retained revision to a replacement link during a queued refresh", async () => {
  const original = async () => remotePage(1);
  const replacement = vi.fn(original);
  let reader = original;
  const m = model(() => new Map([["owner", reader]]));
  const phone = m.connect();
  const initial = await phone.read();
  await phone.open(initial);
  m.reads.invalidateRemote("owner");
  reader = replacement;
  await vi.advanceTimersByTimeAsync(200);
  expect(replacement).not.toHaveBeenCalled();
  expect(phone.replies.map(frame => frame.frameType)).toEqual([SUB_ACK, SUB_RESET]);
  m.reads.dispose();
});

it("skips decoding confirmed rows below a changed head and still pages into them", async () => {
  const remote = remotePage(10);
  const readers: NonNullable<ReturnType<DashboardGateway["owners"]>> = new Map();
  readers.set("older", async (_phone, _n, _cursor, _signal, known) => known ? { ok: true, value: {
    kind: "Unchanged", collection_rev: known, resume_seq: 0n, metadata: tuple("complete"),
  } } : remote);
  const m = model(() => readers);
  const phone = m.connect();
  const first = await phone.read();
  await phone.open(first);
  const restore = vi.spyOn(DashboardHistory.prototype, "restore");
  try {
    m.change();
    await vi.advanceTimersByTimeAsync(150);
    const batch = decodeValue(eventBatch(dashboardChange), eventFields(phone.replies[1]!));
    expect(batch.events[0]!.order.every(item => item.owner === "gateway")).toBe(true);
    expect(restore).not.toHaveBeenCalled();
    const tail = await phone.read(batch.events[0]!.nextCursor);
    expect(tail.page.items.map(item => item instanceof Map && item.get(1)))
      .toEqual(["gateway", ...Array(10).fill("older")]);
  } finally {
    restore.mockRestore();
    m.reads.dispose();
  }
});

it("merges tied owner heads and decodes only the retained rows that make the cut", async () => {
  const readers: NonNullable<ReturnType<DashboardGateway["owners"]>> = new Map();
  for (const id of ["a", "z"]) {
    const page = remotePage(3);
    page.value.items.forEach((row, index) => row.set(8, [100, 90, 1][index]!));
    readers.set(id, async (_phone, _n, _cursor, _signal, known) => known ? { ok: true, value: {
      kind: "Unchanged", collection_rev: known, resume_seq: 0n, metadata: tuple("complete"),
    } } : page);
  }
  const m = model(() => readers);
  const phone = m.connect();
  await phone.open(await phone.read());
  const restore = vi.spyOn(DashboardHistory.prototype, "restore");
  try {
    m.change();
    await vi.advanceTimersByTimeAsync(150);
    const batch = decodeValue(eventBatch(dashboardChange), eventFields(phone.replies[1]!));
    const owners = batch.events[0]!.order.map(item => item.owner);
    expect(owners.slice(0, 3)).toEqual(["a", "gateway", "z"]);
    expect(owners.slice(12, 15)).toEqual(["a", "gateway", "z"]);
    expect(restore).toHaveBeenCalledTimes(4);
  } finally {
    restore.mockRestore();
    m.reads.dispose();
  }
});

it("retains only conditional contributors on mixed links while still displaying v2 rows", async () => {
  const bridge = new ConnectBridge();
  const m = model(phone => bridge.summaryOwners(phone));
  const phone = m.connect();
  bridge.phone(Object.assign(phone.phone, { onConnectNarrowed() {} }));
  for (const [peer, version] of [["a", 2], ["z", 3]] as const) {
    const session = {
      peer, role: PeerRole.dual, peerRole: PeerRole.dual, features: CORE_NATIVE,
      signal: new AbortController().signal, profiles: new Map([[1, 3], [13, version]]),
      receiveScopes: 3n, peerReceiveScopes: 3n, onConnectNarrowed() {}, send() {},
    } as unknown as Session;
    const page = remotePage(1);
    page.value.items[0]!.set(8, 200);
    bridge.peer(session, () => 3, async () => page);
  }
  const retain = vi.spyOn(DashboardHistory.prototype, "retain");
  try {
    const { page } = await phone.read();
    expect(page.items.slice(0, 2).map(item => item instanceof Map && item.get(1))).toEqual(["a", "z"]);
    const history = retain.mock.contexts[0];
    if (!(history instanceof DashboardHistory)) throw new Error("Missing dashboard history");
    expect(history.knownRevision("z")).toEqual(Buffer.alloc(32));
    expect(history.knownRevision("a")).toBeUndefined();
  } finally {
    retain.mockRestore();
    m.reads.dispose();
  }
});

it("stops restoring interleaved rows at the byte limit and continues with the omitted row", async () => {
  const readers: NonNullable<ReturnType<DashboardGateway["owners"]>> = new Map();
  const reviews = Array.from({ length: 8 }, (_, i) =>
    tuple("github", "o".repeat(300), "r".repeat(300), i + 1, "t".repeat(160), "passing", "open"));
  for (const id of ["a", "b"]) {
    const page = remotePage(25);
    page.value.items.forEach((row, index) => row.set(8, 200 - index).set(21, reviews).set(22, reviews.length));
    readers.set(id, async (_phone, _n, _cursor, _signal, known) => known ? { ok: true, value: {
      kind: "Unchanged", collection_rev: known, resume_seq: 0n, metadata: tuple("complete"),
    } } : page);
  }
  const m = model(() => readers);
  const phone = m.connect();
  await phone.open(await phone.read());
  const restore = vi.spyOn(DashboardHistory.prototype, "restore");
  try {
    m.change();
    await vi.advanceTimersByTimeAsync(150);
    const batch = decodeValue(eventBatch(dashboardChange), eventFields(phone.replies[1]!));
    const { order, nextCursor } = batch.events[0]!;
    expect(order.length).toBeLessThan(49);
    expect(nextCursor).toBeDefined();
    const tail = await phone.read(nextCursor);
    const first = tail.page.items[0]!;
    expect(first instanceof Map && first.get(1)).toBe(order.length % 2 ? "b" : "a");
    const summary = first instanceof Map && first.get(2);
    expect(summary instanceof Map && summary.get(1)).toBe(String(Math.floor(order.length / 2)));
    // The encoder has to inspect the first row that does not fit.
    expect(restore).toHaveBeenCalledTimes(order.length + 1);
  } finally {
    restore.mockRestore();
    m.reads.dispose();
  }
});

it("bounds retained owner pages and clears revision hints with the view", () => {
  const history = new DashboardHistory();
  const page = remotePage(1).value;
  const padding = "x".repeat(1024);
  const rows = Array.from({ length: 50 }, (_, i) => new Map(page.items[0]).set(1, String(i))
    .set(4, padding).set(21, [1, 2, 3, 4, 5, 6].map(n => tuple("github", "org", "repo", n, padding.slice(0, 160)))));
  const pages = new Map(Array.from({ length: 32 }, (_, n) => [String(n), { ...page, items: rows }]));
  history.retain(pages);
  const retained = [...pages.keys()].filter(owner => history.knownRevision(owner));
  expect(retained.length).toBeGreaterThan(0);
  expect(retained.length * 50 * (1024 + 6 * 160)).toBeLessThanOrEqual(1536 * 1024);
  expect(history.baseline("0", Buffer.alloc(32, 1))).toBeUndefined();
  expect(history.baseline("0", page.collection_rev)?.items).toHaveLength(50);
  history.dispose();
  expect(history.knownRevision("0")).toBeUndefined();
});

it.each([false, true])("purges history on a later owner's refusal despite a stale cursor (checkpoint expired=%s)", async expire => {
  let changed = false;
  const stale = async () => changed ? failure(E.ERR_CURSOR_EXPIRED) : remotePage();
  const late = Promise.withResolvers<void>();
  const revoked = async () => {
    if (!changed) return remotePage();
    await late.promise;
    return failure(E.ERR_PEER_REVOKED);
  };
  const m = model(() => new Map([["alpha", stale], ["zulu", revoked]]));
  const phone = m.connect();
  const initial = await phone.read();
  await phone.open(initial);
  if (expire) await vi.advanceTimersByTimeAsync(89999);
  changed = true;
  const result = expect(phone.read(initial.page.next_cursor)).rejects.toThrow("Missing head");
  if (expire) await vi.advanceTimersByTimeAsync(1);
  late.resolve();
  await result;
  expect(phone.replies.map(frame => frame.frameType)).toEqual([SUB_ACK, SUB_RESET]);
  expect(eventFields(phone.replies[1]!).get(3)).toBe(E.ERR_SCOPE_DENIED);
  phone.close();
  changed = false;
  expect(await m.connect().open(initial)).toEqual([SUB_RESET]);
  m.reads.dispose();
});

it("keeps grace on unrelated refreshes and purges a revoked pairing even if later restored", async () => {
  let paired = true;
  const m = model(() => new Map(), { retained: (device, grants, owners) =>
    paired && device === "device-a" && grants === 3n ? owners : undefined });
  const first = m.connect();
  const initial = await first.read();
  first.close();
  m.reads.refreshDashboard();
  expect(m.index).toHaveBeenCalledOnce();
  const resumed = m.connect();
  expect(await resumed.open(initial)).toEqual([SUB_ACK]);
  resumed.close();
  paired = false;
  m.reads.refreshDashboard();
  paired = true;
  expect(await m.connect().open(initial)).toEqual([SUB_RESET]);
  m.reads.dispose();
});

it("evicts by latest detachment after reconnecting out of creation order", async () => {
  const m = model();
  const a = m.connect();
  const first = await a.read();
  const b = m.connect("device-b");
  const second = await b.read();
  a.close();
  b.close();
  const again = m.connect();
  expect(await again.open(first)).toEqual([SUB_ACK]);
  await vi.advanceTimersByTimeAsync(1);
  again.close();
  await vi.advanceTimersByTimeAsync(1);
  for (let n = 0; n < 7; n++) {
    const next = m.connect("device-" + n);
    await next.read();
    next.close();
  }
  expect(await m.connect().open(first)).toEqual([SUB_ACK]);
  expect(await m.connect("device-b").open(second)).toEqual([SUB_RESET]);
  m.reads.dispose();
});

it("keeps eight live feeds stable under admission pressure and admits the next phone after detach", async () => {
  const m = model();
  const active = Array.from({ length: 8 }, (_, n) => m.connect("device-" + n));
  for (const phone of active) expect(await phone.open(await phone.read())).toEqual([SUB_ACK]);
  const ninth = m.connect("device-8");
  for (let attempt = 0; attempt < 3; attempt++) {
    await expect(ninth.read()).rejects.toMatchObject({ code: E.ERR_OVERLOADED_BUSY });
    await vi.advanceTimersByTimeAsync(2000);
  }
  expect(m.index).toHaveBeenCalledTimes(8);
  for (const phone of active) expect(phone.replies.map(reply => reply.frameType)).toEqual([SUB_ACK]);
  active[0]!.close();
  expect(await ninth.open(await ninth.read())).toEqual([SUB_ACK]);
  m.reads.dispose();
  expect(vi.getTimerCount()).toBe(0);
});

it("invalidates the least recently detached epoch when a ninth device reads", async () => {
  const m = model();
  const first = m.connect();
  const initial = await first.read();
  first.close();
  for (let n = 0; n < 8; n++) {
    const next = m.connect("device-" + n);
    await next.read();
    next.close();
  }
  expect(await m.connect().open(initial)).toEqual([SUB_RESET]);
  m.reads.dispose();
  expect(vi.getTimerCount()).toBe(0);
});

it("never lets a slow reattachment publish after expiry", async () => {
  const m = model();
  const first = m.connect();
  const initial = await first.read();
  first.close();
  await vi.advanceTimersByTimeAsync(89990);
  m.change();
  const snapshot = await m.index();
  const slow = Promise.withResolvers<typeof snapshot>();
  m.index.mockImplementationOnce(() => slow.promise);
  const next = m.connect();
  const opening = next.open(initial);
  await vi.advanceTimersByTimeAsync(10);
  slow.resolve(snapshot);
  expect(await opening).toEqual([SUB_RESET]);
  expect(await m.connect().open(initial)).toEqual([SUB_RESET]);
  expect(vi.getTimerCount()).toBe(0);
});

it("prunes old changes while preserving a current ACK and resets over-budget replay", async () => {
  const m = model();
  const first = m.connect();
  const initial = await first.read();
  expect(await first.open(initial)).toEqual([SUB_ACK]);
  for (let i = 0; i < 12; i++) {
    m.change();
    await vi.advanceTimersByTimeAsync(500);
  }
  expect(first.replies).toHaveLength(13);
  first.close();
  const next = m.connect();
  expect(await next.open(initial)).toEqual([SUB_RESET]);
  const applied = { epoch: initial.epoch, seq: 12n };
  const current = m.connect();
  expect(await current.open(applied)).toEqual([SUB_ACK]);
  await vi.advanceTimersByTimeAsync(90000);
  current.close();
  expect(await m.connect().open({ ...applied, seq: 11n })).toEqual([SUB_RESET]);
  expect(await m.connect().open(applied)).toEqual([SUB_ACK]);
  m.reads.dispose();
});

it("revalidates each remote contributor before replay and drops its epoch on refusal", async () => {
  let allowed = true;
  const owner = vi.fn(async () => allowed ? { ok: true as const, value: {
    kind: "Page" as const, collection_rev: Buffer.alloc(32), range_rev: Buffer.alloc(32), resume_seq: 0n,
    baseline_token: Buffer.alloc(16), items: [], metadata: tuple("complete"),
  } } : failure(E.ERR_SCOPE_DENIED));
  const m = model(() => new Map([["owner", owner]]));
  const phone = m.connect();
  const initial = await phone.read();
  expect(await phone.open(initial)).toEqual([SUB_ACK]);
  m.change();
  await vi.advanceTimersByTimeAsync(500);
  expect(phone.replies.at(-1)?.frameType).toBe(EVENT_BATCH);
  phone.close();
  allowed = false;
  owner.mockClear();
  const resumed = m.connect();
  expect(await resumed.open(initial)).toEqual([SUB_RESET]);
  expect(eventFields(resumed.replies[0]!).get(3)).toBe(E.ERR_SCOPE_DENIED);
  expect(owner).toHaveBeenCalledOnce();
  allowed = true;
  expect(await m.connect().open(initial)).toEqual([SUB_RESET]);
  expect(vi.getTimerCount()).toBe(0);
});

it("revokes a live stream before the next event can publish", async () => {
  const m = model();
  const first = m.connect();
  const initial = await first.read();
  expect(await first.open(initial)).toEqual([SUB_ACK]);
  m.change();
  Object.assign(first.phone, { receiveScopes: 1n });
  m.reads.refreshDashboard();
  await vi.advanceTimersByTimeAsync(500);
  expect(first.replies.map(frame => frame.frameType)).toEqual([SUB_ACK, SUB_RESET]);
  expect(eventFields(first.replies[1]!).get(3)).toBe(E.ERR_SCOPE_DENIED);
  expect(m.index).toHaveBeenCalledTimes(1);
  expect(await m.connect().open(initial)).toEqual([SUB_RESET]);
});

it.each(["another computer changes", "this phone loses access"] as const)(
  "withholds a first page only from a phone without access when %s during the read", async change => {
    let reader = async () => remotePage(1);
    const late = Promise.withResolvers<void>();
    const m = model(() => new Map([["alpha", reader]]));
    const load = m.index.getMockImplementation()!;
    m.index.mockImplementationOnce(async signal => { await late.promise; return load(signal); });
    const client = m.connect();
    const other = change === "another computer changes";
    const result = other ? expect(client.read().then(({ page }) => page.metadata)).resolves
      .toEqual(tuple([tuple("gateway", "included")], 90))
      : expect(client.read()).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
    if (other) reader = async () => remotePage(1);
    else (client.phone as { receiveScopes: bigint }).receiveScopes = 1n;
    m.reads.refreshDashboard();
    late.resolve();
    await result;
    m.reads.dispose();
  });

/** Two computers that can come and go, and a phone that removes rows itself. */
function pair() {
  const readers: NonNullable<ReturnType<DashboardGateway["owners"]>> = new Map();
  const arrive = (id: string) => {
    const page = remotePage(1);
    page.value.items[0]!.set(8, 200);
    readers.set(id, async () => page);
  };
  const m = model(() => new Map(readers), {
    retained: (_device, _grants, owners) => new Map([...owners].filter(([id, read]) => readers.get(id) === read)),
  });
  const phone = () => {
    const client = m.connect();
    (client.phone.profiles as Map<number, number>).set(13, 6);
    return client;
  };
  const change = (id: string, there: boolean) => {
    if (there) arrive(id);
    else readers.delete(id);
    m.reads.refreshDashboard();
  };
  arrive("alpha");
  return { ...m, phone, change };
}
const changes = (frames: Pwf3Frame[]) => frames.filter(frame => frame.frameType === EVENT_BATCH)
  .flatMap(frame => decodeValue(eventBatch(dashboardChange), eventFields(frame)).events);

it.each([["zulu", true], ["alpha", false]] as const)(
  "withdraws an event still being written only if it introduces the computer that left (%s)", async (left, withdrawn) => {
    const t = pair();
    const client = t.phone();
    await client.open(await client.read());
    const written = Promise.withResolvers<void>();
    client.phone.sendStream = async frame => { client.replies.push(frame); await written.promise; };
    t.change("zulu", true);
    await vi.advanceTimersByTimeAsync(150);
    expect(changes(client.replies).map(event => event.upserts.map(item => item.owner))).toEqual([["zulu"]]);
    t.change(left, false);
    await vi.advanceTimersByTimeAsync(0);
    const reset = client.replies.find(frame => frame.frameType === SUB_RESET);
    expect(reset && eventFields(reset).get(3)).toBe(withdrawn ? E.ERR_SCOPE_DENIED : undefined);
    written.resolve();
    await vi.advanceTimersByTimeAsync(0);
    const last = changes(client.replies).at(-1)!;
    if (!withdrawn) expect(last.metadata.coverage.map(entry => entry.owner)).toEqual(["gateway", "zulu"]);
    t.reads.dispose();
  });

it("never replays a computer that left while the phone was away", async () => {
  const t = pair();
  const first = t.phone();
  const initial = await first.read();
  await first.open(initial);
  t.change("zulu", true);
  await vi.advanceTimersByTimeAsync(150);
  expect(changes(first.replies)).toHaveLength(1);
  first.close();
  t.change("zulu", false);
  const behind = t.phone();
  expect(await behind.open(initial)).toEqual([SUB_RESET]);
  behind.close();
  const current = t.phone();
  expect(await current.open({ epoch: initial.epoch, seq: 1n })).toEqual([SUB_ACK, EVENT_BATCH]);
  const [event] = changes(current.replies);
  expect(event!.upserts.map(item => item.owner)).not.toContain("zulu");
  expect(event!.metadata.coverage.map(entry => entry.owner)).toEqual(["alpha", "gateway"]);
  expect(event!.order.some(row => row.owner === "zulu")).toBe(false);
  t.reads.dispose();
});

it.each([false, true])("removes only the owner that refuses a later page (replay=%s)", async replay => {
  const readers: NonNullable<ReturnType<DashboardGateway["owners"]>> = new Map();
  let allowed = true;
  readers.set("alpha", async () => allowed ? remotePage(1) : failure(E.ERR_SCOPE_DENIED));
  const m = model(() => new Map(readers));
  const client = m.connect();
  (client.phone.profiles as Map<number, number>).set(13, 6);
  const initial = await client.read();
  await client.open(initial);
  // The page was processed, but never reached the phone. Reauthorize its retry.
  if (replay) await client.read(initial.page.next_cursor);
  allowed = false;
  await expect(client.read(initial.page.next_cursor)).rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
  await vi.advanceTimersByTimeAsync(0);
  const [event] = changes(client.replies);
  expect(event!.metadata.coverage.map(entry => entry.owner)).toEqual(["gateway"]);
  expect(client.replies.some(frame => frame.frameType === SUB_RESET)).toBe(false);
  expect((await client.read(event!.nextCursor)).page.items.length).toBeGreaterThan(0);
  m.reads.dispose();
});

it("answers expired, not refused, when a page read outlives a refresh that failed", async () => {
  const t = pair();
  const client = t.phone();
  const initial = await client.read();
  await client.open(initial);
  // The gateway's own list never answers this refresh.
  t.index.mockImplementationOnce(signal => new Promise((_resolve, reject) => {
    signal!.addEventListener("abort", () => reject(new Error("Too slow")), { once: true });
  }));
  t.change("zulu", true);
  t.reads.invalidate();
  await vi.advanceTimersByTimeAsync(4500);
  const page = expect(client.read(initial.page.next_cursor)).rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
  await vi.advanceTimersByTimeAsync(200);
  await page;
  const reset = client.replies.find(frame => frame.frameType === SUB_RESET);
  expect(eventFields(reset!).get(3)).toBe(E.ERR_CURSOR_EXPIRED);
  t.reads.dispose();
});
