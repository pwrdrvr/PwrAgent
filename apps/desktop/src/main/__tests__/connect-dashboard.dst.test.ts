import { afterEach, expect, it, vi } from "vitest";
import { Pwf3CollectionId as Id, WireErrorCode as E, type CollectionResponse, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { failure } from "@pwragent/federation/pwf3/cbor";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { ConnectDashboard } from "../federation/connect-dashboard";

type Result = Pwf3IpcResult<CollectionResponse>;

function page(times: number[], next?: Uint8Array): Result {
  return { ok: true, value: {
    kind: "Page", collection_rev: Buffer.alloc(32), range_rev: Buffer.alloc(32),
    baseline_token: Buffer.alloc(16), resume_seq: 0n, metadata: tuple("complete"), next_cursor: next,
    items: times.map(t => tuple(String(t), undefined, undefined, "Thread", undefined, 1, undefined, t).set(17, "codex")),
  } };
}

function fixture() {
  vi.useFakeTimers();
  const phone = {
    authenticatedConnectIngress: true, peerRole: 1, profiles: new Map([[1, 3], [13, 2]]),
    receiveScopes: 7n, refresh() {},
  };
  const local = vi.fn(async () => page([5, 2]));
  const peers = new Map<string, (session: Session, n: number, cursor: Uint8Array | undefined, signal: AbortSignal) => Promise<Result>>();
  const dashboard = new ConnectDashboard({ local: () => "gateway", owners: () => new Map(peers) }, local);
  const capture = vi.fn();
  const signal = new AbortController().signal;
  const read = (cursor?: Uint8Array) => dashboard.read(phone as unknown as Session,
    { collection_id: Id.THREAD_LIST, scope_params: tuple("gateway", "summary"), page_limit: 2, cursor }, signal, capture);
  return { phone, local, peers, capture, read };
}

afterEach(() => { vi.useRealTimers(); });

it.each(["timer", "grant", "replacement"])("rejects a stale continuation before starting work after %s", async cause => {
  const { phone, local, peers, read } = fixture();
  peers.set("owner", async () => page([4]));
  const head = await read();
  if (!head.ok || head.value.kind !== "Page" || !head.value.next_cursor) throw new Error("Expected continuation");
  if (cause === "timer") vi.advanceTimersByTime(90000);
  if (cause === "grant") phone.receiveScopes = 3n;
  if (cause === "replacement") peers.set("owner", async () => page([4]));
  expect(await read(head.value.next_cursor)).toEqual(failure(E.ERR_CURSOR_EXPIRED));
  expect(local).toHaveBeenCalledOnce();
});

it("discards the entire in-flight result after a late link replacement", async () => {
  const { peers, read, capture } = fixture();
  const delayed = Promise.withResolvers<Result>();
  peers.set("owner", () => delayed.promise);
  const pending = read();
  peers.set("owner", async () => page([4]));
  delayed.resolve(page([10]));
  expect(await pending).toEqual(failure(E.ERR_SCOPE_DENIED));
  expect(capture).not.toHaveBeenCalled();
});

it("stops at a short page boundary until that owner's next unseen rank is known", async () => {
  const { peers, read } = fixture();
  peers.set("owner", async (_phone, _limit, cursor) => cursor ? page([8]) : page([9], Buffer.from([1])));
  const head = await read();
  if (!head.ok || head.value.kind !== "Page" || !head.value.next_cursor) throw new Error("Expected continuation");
  expect(head.value.items).toHaveLength(1);
  const tail = await read(head.value.next_cursor);
  if (!tail.ok || tail.value.kind !== "Page") throw new Error("Missing next page");
  expect(tail.value.items.map(row => row instanceof Map && row.get(1))).toEqual(["owner", "gateway"]);
});

it("admits at most four owner jobs and never discloses refused identities", async () => {
  const { peers, read } = fixture();
  const gate = Promise.withResolvers<void>();
  let active = 0;
  let peak = 0;
  let reads = 0;
  for (let i = 0; i < 19; i++) peers.set("owner-" + i, async () => {
    peak = Math.max(peak, ++active);
    reads++;
    await gate.promise;
    active--;
    return failure(i === 0 ? E.ERR_DEADLINE_EXCEEDED : E.ERR_SCOPE_DENIED);
  });
  const pending = read();
  expect(await read()).toEqual(failure(E.ERR_OVERLOADED_BUSY));
  expect(reads).toBe(4);
  gate.resolve();
  expect(await pending).toMatchObject({ ok: true, value: { metadata: tuple([tuple("gateway", "catching-up")], 90) } });
  expect(peak).toBe(4);
  expect(reads).toBe(19);
});

it("cannot renew an expired checkpoint with a late page", async () => {
  const { peers, read, capture } = fixture();
  const pending = Promise.withResolvers<Result>();
  let first = true;
  peers.set("owner", async () => {
    if (!first) return pending.promise;
    first = false;
    return page([4]);
  });
  const head = await read();
  if (!head.ok || head.value.kind !== "Page" || !head.value.next_cursor) throw new Error("Expected continuation");
  const tail = read(head.value.next_cursor);
  vi.advanceTimersByTime(90000);
  pending.resolve(page([4]));
  expect(await tail).toEqual(failure(E.ERR_CURSOR_EXPIRED));
  expect(capture).toHaveBeenCalledOnce();
});

it("shares one deadline across stalled owner waves and keeps the local page", async () => {
  const { peers, read } = fixture();
  let starts = 0;
  for (let i = 0; i < 19; i++) peers.set("owner-" + i, (_phone, _n, _cursor, signal) => {
    starts++;
    return new Promise(resolve => {
      signal.addEventListener("abort", () => resolve(failure(E.ERR_CANCELLED)), { once: true });
    });
  });
  const result = read();
  await vi.advanceTimersByTimeAsync(5000);
  expect(starts).toBe(4);
  expect(vi.getTimerCount()).toBe(0);
  expect(await Promise.race([result, Promise.resolve("unsettled")])).toMatchObject({
    ok: true, value: { metadata: tuple([tuple("gateway", "catching-up")], 90) },
  });
});
