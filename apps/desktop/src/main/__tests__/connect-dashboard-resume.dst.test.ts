import { afterEach, expect, it, vi } from "vitest";
import { Pwf3CollectionId as Id, Pwf3FrameType, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { CORE_NATIVE, PeerRole, dashboardChange, eventBatch } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { decodeCollectionResponse } from "@pwragent/federation/pwf3/budget-encoder";
import { failure } from "@pwragent/federation/pwf3/cbor";
import type { Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { fields, type Session } from "@pwragent/federation/pwf3-transport/session";
import { eventFields, eventFrame, openParams } from "@pwragent/federation/pwf3-transport/subscriptions";
import { ConnectReads } from "../federation/connect-reads";
import type { DashboardGateway } from "../federation/connect-dashboard";

const { SUB_OPEN, SUB_ACK, EVENT_BATCH, SUB_RESET } = Pwf3FrameType.EventStream;
afterEach(() => vi.useRealTimers());

function model(owners: DashboardGateway["owners"] = () => new Map()) {
  vi.useFakeTimers();
  let version = 0;
  const index = vi.fn(async () => ({ directories: [], threads: Array.from({ length: 51 }, (_, n) => ({
    id: String(n), source: "codex" as const, title: "x".repeat(120) + (n ? n : "new-" + version),
    titleSource: "explicit" as const, inbox: { inInbox: false as const }, updatedAt: 100 - n, linkedDirectories: [],
  })) }));
  const reads = new ConnectReads({
    index, canonicalReview: async () => undefined, read: async () => ({}),
    gateway: { local: () => "gateway", owners },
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
      async read(cursor?: Uint8Array) {
        const params = tuple(Id.THREAD_LIST, tuple("gateway", "summary"), cursor, 50);
        await reads.handle({ lane: 2, streamId: 1, frameType: 1, flags: 0,
          payload: fields("collection.read", 10000, params) }, life.signal, phone);
        const response = decodeCollectionResponse(replies.pop()!.payload.subarray(2));
        if (!response.ok || response.value.kind !== "Page") throw new Error("Missing head");
        const page = response.value;
        return { page, epoch: page.resume_epoch!, seq: page.resume_seq };
      },
      async open({ epoch, seq }: { epoch: bigint; seq: bigint }) {
        const frame = eventFrame(SUB_OPEN, openParams({ subId: 1, topic: "dashboard",
          scope: { kind: "gateway", projection: "summary" }, resume: { epoch, seq } }));
        await reads.handle(frame, life.signal, phone);
        await vi.advanceTimersByTimeAsync(0);
        return replies.map(reply => reply.frameType);
      },
    };
  }
  return { connect, reads, index, change: () => { version++; reads.invalidate(); } };
}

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
