import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import { PWF3_HEADER_BYTES, Pwf3CollectionId as Id, WireErrorCode as E, type CollectionResponse, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import { isOpaqueIdentityLabel, sanitizeMachineDisplayName } from "@pwragent/shared/connect-display-labels";
import { decodeCollectionResponse } from "@pwragent/federation/pwf3/budget-encoder";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { failure } from "@pwragent/federation/pwf3/cbor";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { ConnectDashboard } from "../federation/connect-dashboard";
import { dstRunCount } from "./helpers/dst-kit";

type Result = Pwf3IpcResult<CollectionResponse>;

function page(times: number[], next?: Uint8Array): Result {
  return { ok: true, value: {
    kind: "Page", collection_rev: Buffer.alloc(32), range_rev: Buffer.alloc(32),
    baseline_token: Buffer.alloc(16), resume_seq: 0n, metadata: tuple("complete"), next_cursor: next,
    items: times.map(t => tuple(String(t), undefined, undefined, "Thread", undefined, 1, undefined, t).set(17, "codex")),
  } };
}

function fixture(localId = "gateway") {
  vi.useFakeTimers();
  const phone = {
    authenticatedConnectIngress: true, peerRole: 1, profiles: new Map([[1, 3], [13, 2]]),
    receiveScopes: 7n, refresh() {},
  };
  const local = vi.fn(async (_phone: Session, _cursor: Uint8Array | undefined, _signal: AbortSignal) => page([5, 2]));
  const peers = new Map<string, (session: Session, n: number, cursor: Uint8Array | undefined, signal: AbortSignal) => Promise<Result>>();
  const access = new Map<string, number>(), labels = new Map<string, string>();
  const dashboard = new ConnectDashboard({
    local: () => localId, owners: () => new Map(peers), access: () => new Map(access), labels: () => labels,
  }, local);
  const capture = vi.fn();
  const signal = new AbortController().signal;
  const read = (cursor?: Uint8Array, active = phone) => dashboard.read(active as unknown as Session,
    { collection_id: Id.THREAD_LIST, scope_params: tuple("gateway", "summary"), page_limit: 2, cursor }, signal, capture);
  return { phone, local, peers, access, labels, capture, read };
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

it("discards only the replaced link's in-flight rows", async () => {
  const { peers, read, capture } = fixture();
  const delayed = Promise.withResolvers<Result>();
  peers.set("owner", () => delayed.promise);
  const pending = read();
  peers.set("owner", async () => page([4]));
  delayed.resolve(page([10]));
  const result = await pending;
  if (!result.ok || result.value.kind !== "Page") throw new Error("Expected page");
  expect(result.value.items.map(row => row instanceof Map && row.get(1))).toEqual(["gateway", "gateway"]);
  expect(result.value.metadata).toEqual(tuple([tuple("gateway", "included")], 90));
  expect(capture).toHaveBeenCalledOnce();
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

it("bounds a stalled local read and releases the gateway for another phone", async () => {
  const { read, local, phone } = fixture();
  local.mockImplementationOnce((_phone, _cursor, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  const pending = read();
  await vi.advanceTimersByTimeAsync(4500);
  expect(await Promise.race([pending, Promise.resolve("unsettled")])).toEqual(failure(E.ERR_DEADLINE_EXCEEDED));
  expect(await read(undefined, { ...phone })).toMatchObject({ ok: true });
  expect(local).toHaveBeenCalledTimes(2);
});

it("describes thread access only to phones that negotiated it, and only for owners they already list", async () => {
  for (const profile of [2, 3, 4, 5]) {
    const { phone, peers, access, labels, read } = fixture();
    phone.profiles.set(13, profile);
    peers.set("owner", async () => page([4]));
    peers.set("refused", async () => failure(E.ERR_SCOPE_DENIED));
    for (const id of ["gateway", "owner", "refused", "stranger"]) labels.set(id, "Name of " + id);
    for (const id of ["owner", "refused", "stranger"]) access.set(id, 7);
    const head = await read();
    if (!head.ok || head.value.kind !== "Page" || !(head.value.metadata instanceof Map)) throw new Error("Expected page");
    expect(head.value.metadata.get(1)).toEqual([tuple("gateway", "included"),
      profile === 5 ? tuple("owner", "included", 7, "Name of owner") : tuple("owner", "included")]);
    expect(JSON.stringify([...head.value.metadata.values()], (_, value: unknown) =>
      value instanceof Map ? [...value] : value)).not.toMatch(/refused|stranger/);
  }
});

it.each([undefined, 3])("describes an owner's access as it is after the read when it changes to %s", async next => {
  const { phone, peers, access, read } = fixture();
  phone.profiles.set(13, 5);
  access.set("owner", 7);
  const delayed = Promise.withResolvers<Result>();
  peers.set("owner", () => delayed.promise);
  const pending = read();
  if (next) access.set("owner", next);
  else access.delete("owner");
  delayed.resolve(page([4]));
  expect(await pending).toMatchObject({ ok: true, value: {
    metadata: tuple([tuple("gateway", "included"), tuple("owner", "included", next)], 90, "gateway"),
  } });
});

it("fits all 32 coverage entries at the 128-byte federation identity limit", async () => {
  const ids = Array.from({ length: 32 }, (_, i) => "é".repeat(63) + String(i).padStart(2, "0"));
  const { phone, read, local, peers, access, labels, capture } = fixture(ids[0]);
  phone.profiles.set(13, 5);
  local.mockResolvedValue(page([]));
  const name = "界".repeat(64);
  for (const id of ids.slice(1)) {
    peers.set(id, async () => page([]));
    access.set(id, 7);
    labels.set(id, name);
  }
  const metadata = tuple(ids.map((id, i) => i ? tuple(id, "included", 7, name) : tuple(id, "included")), 90, ids[0]);
  expect(await read()).toMatchObject({ ok: true, value: { items: [], metadata } });
  const bytes = capture.mock.calls[0][0];
  expect(bytes.length + PWF3_HEADER_BYTES + 2).toBeLessThanOrEqual(256 * 1024);
  expect(decodeCollectionResponse(bytes)).toMatchObject({ ok: true, value: { items: [], metadata } });
});

it("omits raw pwr_ instance IDs and opaque labels from dashboard owner metadata on the wire", async () => {
  const peerAId = "pwr_10000001-aaaa-4bbb-8ccc-000000000001";
  const peerBId = "pwr_10000002-aaaa-4bbb-8ccc-000000000002";
  const namedId = "pwr_11111111-2222-4333-8444-555555555555";
  const { phone, peers, access, labels, read } = fixture("pwr_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
  phone.profiles.set(13, 5);
  peers.set(peerAId, async () => page([10]));
  peers.set(peerBId, async () => page([9]));
  peers.set(namedId, async () => page([8]));
  access.set(peerAId, 7);
  access.set(peerBId, 7);
  access.set(namedId, 7);
  labels.set(peerAId, peerAId);
  labels.set(peerBId, `${peerBId} (profile unknown)`);
  labels.set(namedId, "Workstation A / dev");
  const head = await read();
  if (!head.ok || head.value.kind !== "Page" || !(head.value.metadata instanceof Map)) throw new Error("Expected page");
  const entries = new Map((head.value.metadata.get(1) as Map<number, unknown>[]).map(entry => [entry.get(1), entry]));
  expect(entries.get(peerAId)?.get(4)).toBeUndefined();
  expect(entries.get(peerBId)?.get(4)).toBeUndefined();
  expect(entries.get(namedId)?.get(4)).toBe("Workstation A / dev");
});

it("DST: interleaved peer reads, renames, opaque labels, and revocations never emit raw IDs on the wire", async () => {
  const localId = "pwr_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const peerIds = [
    "pwr_10000001-aaaa-4bbb-8ccc-000000000001",
    "pwr_10000002-aaaa-4bbb-8ccc-000000000002",
  ] as const;
  const labelArb = (id: string) => fc.constantFrom(
    undefined,
    id,
    `${id} / dev`,
    "Workstation A",
    "Workstation B / dev",
    "/Users/dev/machine",
  );
  await fc.assert(
    fc.asyncProperty(
      fc.scheduler(),
      fc.array(
        fc.record({
          peerIndex: fc.integer({ min: 0, max: 1 }),
          nextLabel: fc.oneof(labelArb(peerIds[0]), labelArb(peerIds[1])),
          nextAccess: fc.constantFrom(undefined, 3, 7),
        }),
        { minLength: 1, maxLength: 6, size: "max" },
      ),
      async (scheduler, steps) => {
        vi.useFakeTimers();
        const phone = {
          authenticatedConnectIngress: true, peerRole: 1, profiles: new Map([[1, 3], [13, 5]]),
          receiveScopes: 7n, refresh() {},
        };
        const local = vi.fn(async (_phone: Session, _cursor: Uint8Array | undefined, _signal: AbortSignal) => page([5, 2]));
        const peers = new Map<string, (session: Session, n: number, cursor: Uint8Array | undefined, signal: AbortSignal) => Promise<Result>>();
        const access = new Map<string, number>(), labels = new Map<string, string>();
        let observedLabels = new Map<string, string>();
        const dashboard = new ConnectDashboard({
          local: () => localId,
          owners: () => new Map(peers),
          access: () => new Map(access),
          labels: () => {
            observedLabels = new Map(labels);
            return observedLabels;
          },
        }, local);
        const signal = new AbortController().signal;
        for (const [idx, id] of peerIds.entries()) {
          access.set(id, 7);
          labels.set(id, id);
          peers.set(id, () => scheduler.schedule(Promise.resolve(page([20 - idx]))));
        }
        const pending = dashboard.read(phone as unknown as Session,
          { collection_id: Id.THREAD_LIST, scope_params: tuple("gateway", "summary"), page_limit: 2 }, signal, vi.fn());
        for (const step of steps) {
          const targetId = peerIds[step.peerIndex]!;
          scheduler.scheduleFunction(async () => {
            if (step.nextLabel === undefined) labels.delete(targetId);
            else labels.set(targetId, step.nextLabel);
            if (step.nextAccess === undefined) access.delete(targetId);
            else access.set(targetId, step.nextAccess);
          })();
        }
        await scheduler.waitAll();
        const head = await pending;
        expect(head.ok).toBe(true);
        if (!head.ok || head.value.kind !== "Page" || !(head.value.metadata instanceof Map)) return;
        const coverage = head.value.metadata.get(1) as Map<number, unknown>[];
        for (const entry of coverage) {
          const id = String(entry.get(1));
          const wireLabel = entry.get(4);
          if (wireLabel !== undefined) {
            expect(typeof wireLabel).toBe("string");
            expect(isOpaqueIdentityLabel(String(wireLabel), id)).toBe(false);
            expect(wireLabel).toBe(sanitizeMachineDisplayName(observedLabels.get(id), { instanceId: id }));
          }
        }
      },
    ),
    { numRuns: dstRunCount(25) },
  );
});
