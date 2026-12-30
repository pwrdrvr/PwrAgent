import { expect, it } from "vitest";
import { encodeCbor, failure } from "@pwragent/federation/pwf3/cbor";
import { record, tuple } from "@pwragent/federation/pwf3-navigation/wire";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import type { SummaryReader } from "@pwragent/federation/pwf3-transport/connect-bridge";
import { Pwf3PeerRole, WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { ConnectCatalog } from "../federation/connect-catalog";

function connection(peer: string) {
  return { peer, signal: new AbortController().signal, peerRole: Pwf3PeerRole.client, authenticatedConnectIngress: true,
    refresh() {}, receiveScopes: 15n } as unknown as Session;
}

function lab(count = 32) {
  const phone = connection("device");
  const ids = Array.from({ length: count }, (_, i) => "peer-" + String(i + 1).padStart(4, "0"));
  const routes = new Map(ids.map((id, i) => [id, {
    session: connection(id), grant: 15, version: 16, via: i % 2 === 0 ? "relay" : undefined, routeRevision: "a",
    call: async () => failure(E.ERR_SCOPE_DENIED), currentGrant: undefined as (() => number | undefined) | undefined,
  }]));
  const labels = new Map(ids.map(id => [id, "Studio"]));
  const work = { discoveries: 0, summaries: 0, active: 0, peak: 0, time: 0, change: 1, reject: false, wait: undefined as Promise<void> | undefined };
  const readers = new Map<string, SummaryReader>();
  for (const id of ids) {
    readers.set(id, async (_session, limit, cursor) => {
      work.summaries++;
      if (work.reject) return failure(E.ERR_SCOPE_DENIED);
      const start = cursor?.[0] ?? 0;
      return { ok: true, value: {
        kind: "Page", collection_rev: Buffer.alloc(32, work.change), range_rev: Buffer.alloc(32), resume_seq: 0n,
        baseline_token: Buffer.alloc(16), next_cursor: start + limit < 30 ? Buffer.from([start + limit]) : undefined,
        items: Array.from({ length: Math.min(limit, 30 - start) }, (_, i) => tuple(id, start + i)),
      } };
    });
  }
  const catalog = new ConnectCatalog({
    local: () => "gateway", candidates: () => labels, dashboard: () => new Set(ids.slice(0, 31)),
    threads: (_phone, id) => routes.get(id) ?? "offline",
    async discover(_phone, id) {
      work.discoveries++;
      work.peak = Math.max(++work.active, work.peak);
      await work.wait;
      work.active--;
      return routes.has(id);
    },
    summaryReader: (_phone, id) => readers.get(id),
  }, () => work.time);
  const read = (...args: (DetCbor | undefined)[]) => catalog.read(phone, tuple(...args), phone.signal);
  return { catalog, ids, labels, phone, read, readers, routes, work };
}

function list(value: DetCbor | undefined) {
  if (!Array.isArray(value)) throw new Error("Expected a page");
  return value.map(entry => record(entry));
}

it.each([31, 32, 47, 48, 64, 97])("visits each extra identity exactly once for %i peers", async count => {
  const { catalog, ids, phone, read, work } = lab(count);
  const seen: string[] = [];
  const codes = new Set<DetCbor>();
  expect(work.discoveries).toBe(0);
  let page = await read("scan");
  const revision = page?.get(1);
  let pages = 0;
  for (;;) {
    expect(page?.get(1)).toEqual(revision);
    expect(encodeCbor(page!).length).toBeLessThan(2048);
    const rows = list(page!.get(2));
    expect(rows.length).toBe(Math.min(16, count - 31 - seen.length));
    for (const row of rows) {
      const owner = String(row.get(1));
      expect(catalog.admit(phone, owner)).toBeUndefined();
      seen.push(owner);
      codes.add(row.get(5)!);
    }
    expect(++pages).toBeLessThanOrEqual(5);
    if (!page!.has(3)) break;
    const cursor = page!.get(3);
    page = await read("scan", revision, cursor);
    expect(await read("scan", revision, cursor)).toBeUndefined();
  }
  expect(seen).toEqual(ids.slice(31));
  expect(codes.size).toBe(seen.length);
  expect(work.discoveries).toBe(count - 31);
  expect(work.summaries).toBe(Math.ceil((count - 31) / 2));
  expect(work.peak).toBe(Math.min(4, count - 31));
});

it("replaces the scanned page with one selected owner and one single-use thread position", async () => {
  const { catalog, ids, phone, read } = lab(67);
  const page = await read("scan");
  const next = await read("scan", page!.get(1), page!.get(3));
  const id = ids[48]!;
  expect(await read("threads", page!.get(1), ids[31])).toBeUndefined();
  expect(await read("threads", next!.get(1), "Studio")).toBeUndefined();
  const first = await read("threads", next!.get(1), id);
  expect(list(first!.get(2))).toEqual(Array.from({ length: 25 }, (_, i) => tuple(id, i)));
  expect(catalog.admit(phone, id)?.()).toBe(true);
  expect(catalog.admit(connection(phone.peer!), id)).toBeUndefined();
  expect(catalog.admit(phone, ids[47]!)).toBeUndefined();
  const rest = await read("threads", first!.get(1), id, first!.get(3));
  expect(list(rest!.get(2))).toEqual(Array.from({ length: 5 }, (_, i) => tuple(id, 25 + i)));
  expect(await read("threads", first!.get(1), id, first!.get(3))).toBeUndefined();
});

it("never publishes a denied, missing, offline, ambiguous or refusing endpoint", async () => {
  const { ids, routes, labels, read, work } = lab(36);
  labels.delete(ids[31]!);
  routes.delete(ids[32]!);
  routes.get(ids[33]!)!.grant = 0;
  routes.delete(ids[34]!);
  work.reject = true;
  const page = await read("scan");
  expect(page).toEqual(tuple(expect.any(Uint8Array), []));
  for (const id of [...ids.slice(31), "unknown"]) expect(await read("threads", page!.get(1), id)).toBeUndefined();
});

it("rejects late discoveries, cross-session cursors, replaced directories and changed collections", async () => {
  const { catalog, phone, work, ids, read, labels } = lab(64);
  const wait = Promise.withResolvers<void>();
  work.wait = wait.promise;
  const late = read("scan");
  expect(await read("scan")).toBeUndefined();
  catalog.invalidate();
  wait.resolve();
  expect(await late).toBeUndefined();
  const page = await read("scan");
  const more = tuple("scan", page!.get(1), page!.get(3));
  expect(await catalog.read(connection(phone.peer!), more, phone.signal)).toBeUndefined();
  labels.delete(ids[55]!);
  expect(await catalog.read(phone, more, phone.signal)).toBeUndefined();
  const id = ids[31]!;
  const first = await read("threads", (await read("scan"))!.get(1), id);
  work.change++;
  expect(await read("threads", first!.get(1), id, first!.get(3))).toBeUndefined();
  expect(catalog.admit(phone, id)).toBeUndefined();
});

it("requires the same live binding before selection, after discovery and at action admission", async () => {
  for (const phase of ["before", "during", "after"]) {
    for (const change of ["grant", "narrow", "reader", "session", "route", "via", "scopes", "expiry", "drop", "close"]) {
      const { catalog, ids, readers, routes, phone, read, work } = lab(33);
      const id = ids[32]!, owner = routes.get(id)!;
      const page = await read("scan");
      const mutate = () => {
        if (change === "scopes") Object.assign(phone, { receiveScopes: 3n });
        if (change === "grant") routes.set(id, { ...owner, grant: 3 });
        if (change === "reader") readers.set(id, readers.get(ids[31]!)!);
        if (change === "narrow") owner.currentGrant = () => 3;
        if (change === "session") routes.set(id, { ...owner, session: connection(id) });
        if (change === "route") routes.set(id, { ...owner, routeRevision: "b" });
        if (change === "via") routes.set(id, { ...owner, via: "different" });
        if (change === "expiry") work.time += 900_000;
        if (change === "drop") routes.delete(id);
        if (change === "close") catalog.close(phone);
      };
      if (phase === "before") mutate();
      const selecting = read("threads", page!.get(1), id);
      if (phase === "during") mutate();
      expect(!!await selecting, phase + "/" + change).toBe(phase === "after");
      if (phase === "after") mutate();
      expect(catalog.admit(phone, id), phase + "/" + change).toBeUndefined();
    }
  }
});

it("never accepts a late result on a replacement selection of the same identity", async () => {
  const { catalog, ids, phone, read } = lab(32);
  const id = ids[31]!;
  const choose = async () => {
    const scan = await read("scan");
    await read("threads", scan!.get(1), id);
    return catalog.admit(phone, id)!;
  };
  const original = await choose();
  expect(original()).toBe(true);
  const again = await choose();
  expect(original()).toBe(false);
  expect(again()).toBe(true);
  catalog.invalidate();
  expect(again()).toBe(false);
});

it("a scan requires client ingress and both read scopes before any discovery", async () => {
  for (const peerRole of [Pwf3PeerRole.client, Pwf3PeerRole.gateway, Pwf3PeerRole.owner, Pwf3PeerRole.dual]) {
    for (const authenticatedConnectIngress of [true, false]) {
      for (const receiveScopes of [0n, 1n, 2n, 3n, 7n, 15n]) {
        const { phone, read, work } = lab();
        Object.assign(phone, { peerRole, authenticatedConnectIngress, receiveScopes });
        const expected = peerRole === Pwf3PeerRole.client && authenticatedConnectIngress && receiveScopes >= 3n;
        expect(!!await read("scan")).toBe(expected);
        expect(work.discoveries).toBe(Number(expected));
      }
    }
  }
});

it("cancellation ends the whole batch and leaves no late choices or usable cursor", async () => {
  const { catalog, phone, work } = lab(65);
  const gate = Promise.withResolvers<void>();
  work.wait = gate.promise;
  const cancel = new AbortController();
  const pending = catalog.read(phone, tuple("scan"), cancel.signal);
  expect(work.active).toBe(4);
  cancel.abort();
  gate.resolve();
  expect(await pending).toBeUndefined();
  expect(work.discoveries).toBe(4);
  expect(work.summaries).toBe(0);
});

it("advertises only ordinary phone work and the intersection of device and owner rights", async () => {
  const { ids, routes, read } = lab(34);
  for (const [index, grant] of [3, 7, 15].entries()) {
    const owner = routes.get(ids[index + 31]!)!;
    owner.grant = grant;
    owner.version = index ? 23 : 5;
  }
  const rows = list((await read("scan"))?.get(2));
  expect(rows.map(row => [row.get(3), row.get(4)])).toEqual([[3, 5], [7, 20], [15, 20]]);
  const limited = lab(32);
  Object.assign(limited.phone, { receiveScopes: 3n });
  expect(list((await limited.read("scan"))?.get(2))[0]!.get(3)).toBe(3);
});
