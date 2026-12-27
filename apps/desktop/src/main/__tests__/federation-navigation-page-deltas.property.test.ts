import fc from "fast-check";
import { expect, it } from "vitest";
import { FEDERATION_CAPABILITIES } from "@pwragent/shared/contracts/federation";
import { NAVIGATION_QUERY_MAX_RESULT_BYTES, type NavigationQueryPage, type NavigationQueryRequest, type FederationNavigationPageRequest, type FederationNavigationPageResult } from "@pwragent/shared/contracts/navigation";
import { createNavigationQuerySnapshot, type NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import { NavigationQueryStore } from "@pwragent/owner-core/navigation-query-store";
import { FEDERATION_BACKEND_METHOD_CAPABILITIES, FederationRemoteBackendClient } from "../federation/federation-backend-bridge";
import { registerNavigationBackendHandlers } from "../federation/federation-navigation-handlers";
import { FederationRouter } from "../federation/federation-router";
import { FederationRpcEndpoint } from "../federation/federation-rpc";
import { navigationRequestForOwner } from "../federation/federation-navigation-query";
import { expandOwnerPage, FederationNavigationPageDeltas } from "../federation/federation-navigation-page-deltas";
import { RemoteNavigationPageBaselines } from "../federation/remote-navigation-page-baselines";
import { NavigationWindowPageDeltas } from "../app-server/navigation-window-page-deltas";
import { expandNavigationRemoteOwner } from "@pwragent/shared/navigation-remote-owner";
import { expandWindowNavigationPage, NavigationWindowQueries } from "../../renderer/src/lib/navigation-window-queries";
import { readFederationPinnedSnapshot, type PinnedNavigationReadState } from "../federation/federation-collection-client";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount, SimulatedEnvelopeQueue } from "./helpers/dst-kit";

const target = { scope: "remote" as const, instanceId: "owner" };
function fixture(inventory: number, beforeIndex?: () => Promise<void>) {
  const threads: NavigationQueryIndex["threads"] = Array.from({ length: inventory }, (_, i) => ({
    id: String(i), source: "codex", title: `Thread ${i}`, titleSource: "explicit", linkedDirectories: [],
    updatedAt: inventory - i, createdAt: 1, inbox: { inInbox: true },
  }));
  const directories: NavigationQueryIndex["directories"] = [];
  let coverage: "complete" | "degraded" = "complete";
  const snapshot = () => createNavigationQuerySnapshot({ threads: [...threads], directories: [...directories], coverage: { state: coverage } });
  let index = snapshot();
  let store = new NavigationQueryStore();
  const project = (request: NavigationQueryRequest, viewer: string) => store.readPage({
    request, scopeKey: viewer, incremental: true, loadIndex: async () => {
      if (beforeIndex) await beforeIndex();
      return index;
    },
  });
  const router = new FederationRouter({ localInstanceId: target.instanceId, methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES });
  registerNavigationBackendHandlers({ router, backend: {
    getNavigationQueryPage: (request, options) => project(request, options!.requesterInstanceId!),
  } });
  function connect(viewer: string, negotiated = true, maxEntries?: number, navigation = true) {
    const results: FederationNavigationPageResult[] = [];
    const ipc: NavigationQueryPage[] = [];
    let requests = 0;
    const rpc = new FederationRpcEndpoint({ localInstanceId: viewer, remoteInstanceId: target.instanceId,
      sendEnvelope: (frame) => {
        requests++;
        void router.routeEnvelope({ envelope: JSON.parse(JSON.stringify(frame)), sourcePeerId: viewer });
      } });
    const reconnect = () => router.registerConnection({ peerId: viewer, capabilities: FEDERATION_CAPABILITIES.filter(
      (cap) => (negotiated || cap !== "navigation_page_deltas_v1") && (navigation || cap !== "thread_navigation")),
      sendEnvelope: (frame) => {
        const wire = JSON.parse(JSON.stringify(frame));
        if (wire.kind === "response") results.push(wire.result);
        rpc.receiveEnvelope(wire);
      } });
    reconnect();
    const backend = new FederationRemoteBackendClient(rpc);
    const cache = new RemoteNavigationPageBaselines(undefined, maxEntries);
    const window = new NavigationWindowPageDeltas();
    const raw = async (sent: FederationNavigationPageRequest): Promise<FederationNavigationPageResult> =>
      backend.getNavigationQueryPage(navigationRequestForOwner(sent, target));
    const read = (request: NavigationQueryRequest) => cache.read(request, raw, negotiated);
    const windowApi = { getNavigationQueryPage: async (request: NavigationQueryRequest, consumerId?: string) => {
      const page = await read(request);
      const mounted = { ...page, remoteOwner: { instanceId: "owner", instanceLabel: "Owner" } };
      const patch = window.encode(consumerId ?? viewer, request.windowPageBase ?? "", mounted);
      ipc.push(JSON.parse(JSON.stringify(patch)));
      return expandNavigationRemoteOwner(patch);
    } };
    return { backend, read, raw, results, ipc, reconnect, windowApi, requests: () => requests };
  }
  const fresh = (query: NavigationQueryRequest) => new NavigationQueryStore().readPage({ request: navigationRequestForOwner(query, target),
    scopeKey: "viewer", incremental: true, loadIndex: async () => snapshot() });
  return { connect, fresh, threads, directories, publish: (state = coverage) => { coverage = state; index = snapshot(); }, restart: () => { store = new NavigationQueryStore(); } };
}

function request(pageSize: number): NavigationQueryRequest {
  return { protocol: 2, consumer: "main-sidebar", federationTarget: target, query: { kind: "lens", lens: "inbox" }, pageSize };
}

it("sends only a visible unread edit and then acknowledges the retained first page over RPC", async () => {
  const f = fixture(32);
  const viewer = f.connect("viewer");
  const query = request(8);
  const window = new NavigationWindowQueries(viewer.windowApi);
  try {
    const first = Promise.withResolvers<void>();
    window.subscribe(() => {
      const inbox = window.getSnapshot().resources.get("inbox");
      if (inbox?.state.page && !inbox.loading) first.resolve();
    });
    window.setDemand(new Map([["inbox", query]]));
    await first.promise;
    f.threads[0] = { ...f.threads[0]!, inbox: { inInbox: false } };
    f.publish();
    const invalidate = () => window.invalidate(undefined, [target], { backend: "codex", federationTarget: target,
      notification: { method: "navigation/invalidated", params: { sourceMethod: "navigation/thread/seen", threadId: "0" } } });
    invalidate();
    await window.refresh(undefined, [target], true);
    const edited = window.getSnapshot().resources.get("inbox")!.state.page!;
    expect(edited.entries[0]!.row.inbox.inInbox).toBe(false);
    invalidate();
    await window.refresh(undefined, [target], true);
    expect(window.getSnapshot().resources.get("inbox")!.state.page!.entries).toEqual(edited.entries);
    expect(viewer.requests()).toBe(3);
    expect(viewer.ipc.map(page => page.entries.length)).toEqual([8, 1, 0]);
    expect(viewer.results.map(page => page.entries.length)).toEqual([8, 1, 0]);
  } finally { window.dispose(); }
});

it("sends one changed row across a viewer range when the owner rotates its cursors", async () => {
  const f = fixture(208);
  const viewer = f.connect("viewer");
  const window = new NavigationWindowQueries(viewer.windowApi);
  const rows = () => window.getSnapshot().resources.get("inbox")!.state.page!.entries.map(entry => entry.row);
  try {
    window.setDemand(new Map([["inbox", request(8)]]));
    await window.refresh();
    await window.loadMore("inbox");
    await window.loadMore("inbox");
    const before = rows();
    expect(before).toHaveLength(208);
    f.threads[9] = { ...f.threads[9]!, title: "changed at the owner" };
    f.publish();
    window.invalidate(undefined, [target], { backend: "codex", federationTarget: target,
      notification: { method: "navigation/invalidated", params: { sourceMethod: "thread/name/updated", threadId: "9" } } });
    await window.refresh(undefined, [target], true);
    expect(rows().map(row => [row.id, row.title])).toEqual(f.threads.map(row => [row.id, row.title]));
    const cursor = viewer.results[0]!.nextCursor;
    expect(viewer.results[3]!.nextCursor).not.toBe(cursor);
    expect(viewer.results.map(page => page.entries.length)).toEqual([8, 100, 100, 0, 1, 0]);
    // The older cursor still selects its immutable snapshot.
    const old = await viewer.read({ ...request(100), cursor });
    expect(old.entries.map(entry => entry.row.title)).toEqual(before.slice(8, 108).map(row => row.title));
  } finally { window.dispose(); }
});

it("keeps owner cursors immutable through edits, and falls back on restart, reconnect and viewer eviction", async () => {
  const f = fixture(32);
  const viewer = f.connect("viewer", true, 1);
  const first = await viewer.read(request(8));
  const next = { ...request(8), cursor: first.nextCursor };
  const retained = await viewer.read(next);
  f.threads[8] = { ...f.threads[8]!, title: "changed at the owner" };
  f.publish();
  expect(await viewer.read(next)).toEqual(retained);
  expect(viewer.results.at(-1)!.entries).toHaveLength(0);
  await viewer.read(request(8));
  expect(viewer.results.at(-1)!.entries).toHaveLength(8);
  viewer.reconnect();
  await viewer.read(request(8));
  expect(viewer.results.at(-1)!.entries).toHaveLength(8);
  f.restart();
  expect((await viewer.read(request(8))).ownerEpoch).not.toBe(first.ownerEpoch);
  expect(viewer.results.at(-1)!.entries).toHaveLength(8);
  await expect(viewer.read(next)).rejects.toThrow(/cursor expired/i);
});

it("scopes tokens to the authenticated requester, page size, view and anchor and serves legacy peers", async () => {
  const f = fixture(32);
  const viewer = f.connect("one");
  const other = f.connect("two");
  const legacy = f.connect("legacy", false);
  const query = request(8);
  const first = await viewer.raw({ ...query, ownerPageBase: "" });
  const base = first.ownerPagePatch!.token;
  const denied = f.connect("denied", true, undefined, false);
  await expect(denied.raw({ ...query, ownerPageBase: base })).rejects.toThrow(/capability|permission/i);
  for (const wire of [
    await other.raw({ ...query, ownerPageBase: base }),
    await viewer.raw({ ...request(7), ownerPageBase: base }),
    await viewer.raw({ ...query, query: { kind: "lens", lens: "recents" }, ownerPageBase: base }),
    await viewer.raw({ ...query, anchor: { kind: "thread", ref: first.entries[0]!.row.ref }, ownerPageBase: base }),
  ]) {
    expect(wire.entries.length).toBeGreaterThan(0);
    expect(wire.ownerPagePatch?.base).toBeUndefined();
  }
  const attention = { ...query, query: { kind: "lens" as const, lens: "attention" as const },
    attentionView: { id: "window-a", promoteOnTurnEnd: true } };
  const attentionBase = (await viewer.raw({ ...attention, ownerPageBase: "" })).ownerPagePatch!.token;
  expect((await viewer.raw({ ...attention, attentionView: { ...attention.attentionView, id: "window-b" },
    ownerPageBase: attentionBase })).ownerPagePatch?.base).toBeUndefined();
  expect((await legacy.raw({ ...query, ownerPageBase: base })).ownerPagePatch).toBeUndefined();
  expect((await viewer.raw(query)).ownerPagePatch).toBeUndefined();
  await legacy.read(query);
  await legacy.read(query);
  expect(legacy.results.at(-1)!.entries).toHaveLength(8);
  // An interrupted refresh must not force the viewer to download unchanged rows again.
  await viewer.raw({ ...query, ownerPageBase: base });
  expect((await viewer.raw({ ...query, ownerPageBase: base })).entries).toHaveLength(0);
});

it("keeps project dependency proofs inline across older and delta-capable peer connections", async () => {
  const f = fixture(8);
  const directoryKey = "directory:/project";
  f.threads[1] = { ...f.threads[1]!, parentThreadId: "0", parentThreadBackend: "codex" };
  f.directories.push({ key: directoryKey, path: "/project", label: "Project", kind: "directory",
    needsAttentionCount: 0, threadKeys: f.threads.map((thread) => `codex:${thread.id}`) });
  f.publish();
  const query: FederationNavigationPageRequest = { ...request(8), windowProjectProofView: "local-window",
    query: { kind: "children", directoryKey, parent: { backend: "codex", threadId: "0" } } };
  expect(navigationRequestForOwner(query, target).windowProjectProofView).toBeUndefined();
  for (const negotiated of [false, true]) {
    const peer = f.connect(String(negotiated), negotiated);
    const wire = await peer.raw({ ...query, ownerPageBase: "" });
    expect(wire.entries.map(({ row }) => row.id)).toEqual(["1"]);
    expect(wire.metadataDependencies?.threadKeys).toHaveLength(8);
    expect(wire.windowProjectProof).toBeUndefined();
  }
});

it("reconstructs fresh owner projections through generated membership, order, metadata and connection changes", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.tuple(fc.nat(31),
    fc.constantFrom("unread", "insert", "promote", "remove", "rename", "coverage", "restart", "reconnect")),
  { minLength: 5, maxLength: 15 }), async (ops) => {
    const f = fixture(32);
    const viewer = f.connect("viewer");
    const query = request(8);
    await viewer.read(query);
    for (const [step, [id, edit]] of ops.entries()) {
      const i = id % f.threads.length;
      const row = f.threads[i]!;
      if (edit === "restart") f.restart();
      else if (edit === "reconnect") viewer.reconnect();
      else if (edit === "insert") f.threads.push({ ...row, id: `inserted-${step}`, updatedAt: 100 + step });
      else if (edit === "remove") f.threads.splice(i, 1);
      else if (edit === "promote") f.threads[i] = { ...row, updatedAt: 100 + step };
      else if (edit === "rename") f.threads[i] = { ...row, title: `revision ${step}` };
      else if (edit === "unread") f.threads[i] = { ...row, inbox: { inInbox: !row.inbox?.inInbox } };
      f.publish(edit === "coverage" ? "degraded" : "complete");
      const reconstructed = await viewer.read(query);
      // A fresh store issues its own cursor, generation and epoch for the same projection.
      const contents = ({ generation: _generation, ownerEpoch: _epoch, nextCursor, ...page }: NavigationQueryPage) =>
        ({ ...page, more: Boolean(nextCursor) });
      expect(contents(reconstructed)).toEqual(contents(await f.fresh(query)));
    }
  }), { numRuns: 6 });
});

it("recovers an unapplicable delta in one extra read", async () => {
  const f = fixture(32);
  const viewer = f.connect("viewer");
  const query = request(8);
  const cache = new RemoteNavigationPageBaselines();
  const first = await cache.read(query, viewer.raw, true);
  let recoveredReads = 0;
  const repaired = await cache.read(query, async sent => {
    const wire = await viewer.raw(sent);
    if (++recoveredReads === 1) {
      return { ...wire, ownerPagePatch: { ...wire.ownerPagePatch!, slots: { 0: 1000 } } };
    }
    expect(sent.ownerPageBase).toBe("");
    return wire;
  }, true);
  expect(recoveredReads).toBe(2);
  expect(repaired).toEqual(first);
});

it.each(["older first", "newer first"])("retains the newest accepted token when overlapping replies arrive %s", async delivery => {
  const f = fixture(32);
  const viewer = f.connect("viewer");
  const query = request(8);
  const cache = new RemoteNavigationPageBaselines();
  const first = await cache.read(query, viewer.raw, true);
  function delayedRead() {
    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const page = cache.read(query, async sent => {
      const wire = await viewer.raw(sent);
      arrived.resolve();
      await release.promise;
      return wire;
    }, true);
    return { arrived: arrived.promise, release: release.resolve, page };
  }
  const older = delayedRead();
  await older.arrived;
  f.threads[0] = { ...f.threads[0]!, title: "new" };
  f.publish();
  const newer = delayedRead();
  await newer.arrived;
  for (const pending of delivery === "older first" ? [older, newer] : [newer, older]) {
    pending.release();
    await pending.page;
  }
  expect(await older.page).toEqual(first);
  expect((await newer.page).entries[0]!.row.title).toBe("new");
  expect(await cache.read(query, viewer.raw, true)).toEqual(await newer.page);
  expect(viewer.results.at(-1)!.entries).toHaveLength(0);
});

it("drops removed directory slots, including the last row, and preserves fresh counts", async () => {
  const f = fixture(0);
  for (const key of ["alpha", "beta", "gamma"]) {
    f.directories.push({ key, label: key, kind: "directory", threadKeys: [], needsAttentionCount: 0 });
  }
  f.publish();
  const viewer = f.connect("viewer");
  const query = { ...request(8), query: { kind: "directory-index" as const } };
  expect((await viewer.read(query)).directories).toHaveLength(3);
  f.directories.splice(1, 1);
  f.publish();
  const removed = await viewer.read(query);
  expect(removed.directories).toEqual((await f.fresh(query)).directories);
  expect(viewer.results.at(-1)!.directories).toHaveLength(0);
  expect(viewer.results.at(-1)!.ownerPagePatch?.length).toBe(2);
  f.directories.length = 0;
  f.publish();
  expect((await viewer.read(query)).directories).toEqual([]);
  expect(viewer.results.at(-1)!.ownerPagePatch?.length).toBe(0);
});

it("charges an unchanged page only once when its viewer confirms it", async () => {
  const query = request(1);
  const page = await fixture(1).fresh(query);
  // One copy fits the requester budget, two do not.
  page.entries[0]!.orderKey = "x".repeat(129 * 1024);
  const encoder = new FederationNavigationPageDeltas();
  const connection = {};
  let ownerPageBase = encoder.encode("viewer", connection, query, page).ownerPagePatch!.token;
  for (let i = 0; i < 2; i++) {
    const result = encoder.encode("viewer", connection, { ...query, ownerPageBase }, page);
    expect(result.entries).toHaveLength(0);
    ownerPageBase = result.ownerPagePatch!.token;
  }
});

it("keeps the accepted base when three overlapping reads see the same edit", async () => {
  const f = fixture(8);
  const query = request(8);
  const viewer = f.connect("viewer");
  const cache = new RemoteNavigationPageBaselines();
  await cache.read(query, viewer.raw, true);
  f.threads[2] = { ...f.threads[2]!, title: "first edit" };
  f.publish();
  // The last-issued read reaches the owner first. Two older requests still echo the original token.
  const older = [0, 1].map(() => {
    const gate = Promise.withResolvers<void>();
    const read = cache.read(query, async sent => {
      await gate.promise;
      return viewer.raw(sent);
    }, true);
    return { gate, read };
  });
  await cache.read(query, viewer.raw, true);
  for (const { gate, read } of older) {
    gate.resolve();
    await read;
  }
  f.threads[5] = { ...f.threads[5]!, title: "second edit" };
  f.publish();
  const page = await cache.read(query, viewer.raw, true);
  expect(page.entries).toEqual((await f.fresh(query)).entries);
  expect(viewer.results.at(-1)!.entries).toHaveLength(1);
});

it("drops old offers before a head edit can evict the next live continuation", async () => {
  const query = request(2);
  const viewer = fixture(4).connect("source");
  const page = await viewer.read(query);
  const continuation = { ...query, cursor: page.nextCursor };
  const tail = await viewer.read(continuation);
  // Two pages fit together. Retaining a second copy of the head would displace the tail.
  page.entries[0]!.orderKey = "x".repeat(100 * 1024);
  tail.entries[0]!.orderKey = "y".repeat(100 * 1024);
  const encoder = new FederationNavigationPageDeltas();
  const connection = {};
  const headBase = encoder.encode("viewer", connection, query, page).ownerPagePatch!.token;
  const tailBase = encoder.encode("viewer", connection, continuation, tail).ownerPagePatch!.token;
  page.entries[1]!.row.title = "edited";
  expect(encoder.encode("viewer", connection, { ...query, ownerPageBase: headBase }, page).entries).toHaveLength(1);
  expect(encoder.encode("viewer", connection, { ...continuation, ownerPageBase: tailBase }, tail).entries).toHaveLength(0);
});

it("evicts a busy requester's own pages first under key and byte pressure", async () => {
  const query = request(1);
  const page = await fixture(1).fresh(query);
  const connection = {};
  for (const [count, orderBytes] of [[65, 10], [2, 129 * 1024]] as const) {
    // Two large order keys exceed the requester's 256 KiB even with just one row each.
    const encoder = new FederationNavigationPageDeltas();
    const quiet = encoder.encode("quiet", connection, query, page).ownerPagePatch!.token;
    const entry = { ...page.entries[0]!, orderKey: "x".repeat(orderBytes) };
    const offers = Array.from({ length: count }, (_, i) => {
      const continuation = { ...query, cursor: String(i + 1) };
      const current = { ...page, rangeStart: i + 1, entries: [entry] };
      const ownerPageBase = encoder.encode("busy", connection, continuation, current).ownerPagePatch!.token;
      return { request: { ...continuation, ownerPageBase }, current };
    });
    // Inspect both without committing the first miss and displacing the second page.
    expect(encoder.offer("busy", connection, offers[0]!.request, offers[0]!.current).result.entries).toHaveLength(1);
    expect(encoder.offer("busy", connection, offers[1]!.request, offers[1]!.current).result.entries).toHaveLength(0);
    expect(encoder.encode("quiet", connection, { ...query, ownerPageBase: quiet }, page).entries).toHaveLength(0);
  }
});

it("evicts owner fingerprints across requesters and keeps full baseline offers within the result budget", async () => {
  const f = fixture(32);
  const query = request(8);
  const page = await f.fresh(query);
  const encoder = new FederationNavigationPageDeltas();
  const connection = {};
  const base = encoder.encode("first", connection, query, page).ownerPagePatch!.token;
  for (let i = 0; i < 128; i++) encoder.encode(String(i), connection, query, page);
  expect(encoder.encode("first", connection, { ...query, ownerPageBase: base }, page).entries).toHaveLength(8);
  const last = page.entries.at(-1)!.row;
  last.title += "x".repeat(NAVIGATION_QUERY_MAX_RESULT_BYTES - Buffer.byteLength(JSON.stringify(page)));
  expect(Buffer.byteLength(JSON.stringify(page))).toBe(NAVIGATION_QUERY_MAX_RESULT_BYTES);
  expect(encoder.encode("first", connection, { ...query, ownerPageBase: "" }, page)).toBe(page);
});

it("acknowledges a complete page at the wire byte limit and resumes deltas after it shrinks", async () => {
  const f = fixture(1);
  const query = request(8);
  const bytes = (value: NavigationQueryPage) => Buffer.byteLength(JSON.stringify(value));
  const small = await f.fresh(query);
  f.threads[0] = { ...f.threads[0]!, title: small.entries[0]!.row.title
    + "x".repeat(NAVIGATION_QUERY_MAX_RESULT_BYTES - bytes(small) - 4) };
  f.publish();
  const viewer = f.connect("viewer");
  for (let i = 0; i < 3; i++) {
    expect((await viewer.read(query)).entries[0]!.row.title.length).toBe(f.threads[0]!.title.length);
  }
  expect(bytes(viewer.results[0]!)).toBeGreaterThan(NAVIGATION_QUERY_MAX_RESULT_BYTES - 64);
  expect(viewer.results[0]!.ownerPagePatch).toBeUndefined();
  expect(viewer.results.map(page => page.entries.length)).toEqual([1, 0, 0]);
  expect(bytes(viewer.results[1]!)).toBeLessThan(1024);
  f.threads[0] = { ...f.threads[0]!, title: "small again" };
  f.publish();
  expect((await viewer.read(query)).entries[0]!.row.title).toBe("small again");
  expect(viewer.results.at(-1)!.ownerPagePatch?.token).toBeTruthy();
});

it.each(["entries", "directories", "modelGroups"] as const)("recovers malformed %s and rejects a malformed fresh page", async field => {
  const f = fixture(4);
  const viewer = f.connect("viewer");
  const cache = new RemoteNavigationPageBaselines();
  const query = request(2);
  const page = await cache.read(query, viewer.raw, true);
  let reads = 0;
  const malformed = (wire: FederationNavigationPageResult) =>
    ({ ...wire, [field]: field === "entries" ? undefined : {} }) as FederationNavigationPageResult;
  expect(await cache.read(query, async sent => {
    const wire = await viewer.raw(sent);
    return ++reads === 1 ? malformed(wire) : wire;
  }, true)).toEqual(page);
  expect(reads).toBe(2);
  reads = 0;
  await expect(cache.read(query, async sent => {
    reads++;
    return malformed(await viewer.raw(sent));
  }, true)).rejects.toThrow("fresh owner page");
  expect(reads).toBe(2);
});

function mountedGroup(size: number, negotiated = true, beforeIndex?: () => Promise<void>) {
  const f = fixture(size, beforeIndex);
  for (let i = 1; i < size; i++) f.threads[i] = { ...f.threads[i]!, parentThreadId: "0", parentThreadBackend: "codex" };
  f.publish();
  const viewer = f.connect("viewer", negotiated);
  const state: PinnedNavigationReadState = new Map();
  const edit = (title: string, index = 1) => {
    f.threads[index] = { ...f.threads[index]!, title };
    f.publish();
  };
  const read = (backend: Pick<FederationRemoteBackendClient, "getNavigationQueryPage"> = viewer.backend, deadlineAt?: number) =>
    readFederationPinnedSnapshot(backend, ["codex:0"], { deadlineAt }, state, negotiated);
  return { ...viewer, read, edit, state };
}

it("refreshes a changed mounted child without resending its siblings and rebaselines on replacement", async () => {
  const group = mountedGroup(32);
  const first = await group.read();
  expect(first.threads).toHaveLength(32);
  expect((await group.read()).threads).toEqual(first.threads);
  expect(group.results.at(-1)!.unchanged).toBe(true);
  group.edit("updated");
  const next = await group.read();
  expect(next.threads).toEqual(first.threads.map(row => row.id === "1" ? expect.objectContaining({ id: "1", title: "updated" }) : row));
  expect(group.results.at(-1)!.entries.map(entry => entry.row.id)).toEqual(["1"]);
  group.reconnect();
  group.edit("replaced");
  expect((await group.read()).threads.find(row => row.id === "1")?.title).toBe("replaced");
  expect(group.results.at(-1)!.entries).toHaveLength(32);
  expect(group.requests()).toBe(4);
  const legacy = mountedGroup(8, false);
  await legacy.read();
  legacy.edit("legacy");
  expect((await legacy.read()).threads.find(row => row.id === "1")?.title).toBe("legacy");
  expect(legacy.results[1]!.entries).toHaveLength(8);
  await legacy.read();
  expect(legacy.results[2]!.unchanged).toBe(true);
});

it("sends only a changed child across a complete multi-page pin refresh", async () => {
  const group = mountedGroup(104);
  await group.read();
  group.edit("changed");
  const next = await group.read();
  expect(new Set(next.threads.map(row => row.id)).size).toBe(104);
  expect(next.threads.find(row => row.id === "1")?.title).toBe("changed");
  expect(group.results.map(page => page.entries.length)).toEqual([100, 4, 1, 0]);
  expect(group.results[3]!.ownerPagePatch?.base).toBe(group.results[1]!.ownerPagePatch!.token);
  expect((await group.read()).threads).toEqual(next.threads);
  expect(group.results.at(-1)!.unchanged).toBe(true);
  const last = group.results[1]!.entries.at(-1)!.row.id;
  group.edit("tail", Number(last));
  const refreshed = await group.read();
  expect(refreshed.threads.find(row => row.id === last)?.title).toBe("tail");
  expect(group.results.slice(-2).map(page => page.entries.length)).toEqual([0, 1]);
});

it("uses a moved continuation only for its authenticated group, session, owner epoch and page limit", async () => {
  const f = fixture(4);
  const query: FederationNavigationPageRequest = {
    protocol: 2, consumer: "main-sidebar", readReason: "pins", pageSize: 4,
    query: { kind: "group-members", roots: f.threads.map(row => ({ backend: row.source, threadId: row.id })) },
  };
  const page = await f.fresh(query);
  expect(page.entries).toHaveLength(4);
  const prior = { ...page, rangeStart: 1, entries: page.entries.slice(1) };
  const next = { ...page, rangeStart: 2, entries: page.entries.slice(2) };
  const encoder = new FederationNavigationPageDeltas({ shiftedPinContinuations: true });
  const session = {};
  const first = encoder.encode("viewer", session, { ...query, cursor: "before", ownerPageBase: "" }, prior);
  const token = first.ownerPagePatch!.token;
  const offered = { ...query, cursor: "current", ownerPageBase: token };
  const patched = encoder.encode("viewer", session, offered, next);
  expect(patched.entries).toHaveLength(0);
  expect(expandOwnerPage(patched, { token, page: prior, pinStart: 2 })).toEqual(next);
  expect(expandOwnerPage(patched, { token, page: prior })).toBeUndefined();
  expect(expandOwnerPage(patched, { token, page: prior, pinStart: 3 })).toBeUndefined();
  for (const full of [
    encoder.encode("other", session, offered, next),
    encoder.encode("viewer", {}, offered, next),
    encoder.encode("viewer", session, { ...offered, pageSize: 3 }, next),
    encoder.encode("viewer", session, offered, { ...next, queryKey: "another group" }),
    encoder.encode("viewer", session, offered, { ...next, ownerEpoch: "restarted" }),
    encoder.encode("viewer", session, { ...offered, ownerPageBase: token + "expired" }, next),
  ]) {
    expect(full.ownerPagePatch?.base).toBeUndefined();
    expect(full.entries).toEqual(next.entries);
  }
});

it("rejects a continuation repair that skips a row and keeps the prior complete group", async () => {
  const group = mountedGroup(104);
  const first = await group.read();
  const retained = structuredClone(group.state);
  expect(retained.size).toBe(1);
  group.edit("new title");
  let continuations = 0;
  await expect(group.read({ getNavigationQueryPage: async request => {
    const page = await group.backend.getNavigationQueryPage(request);
    if (!request.cursor) return page;
    continuations++;
    return { ...page, rangeStart: page.rangeStart! + 1, entries: page.entries.slice(1) };
  } })).rejects.toThrow(/inconsistent|invalid page patch/);
  expect(continuations).toBe(2);
  expect(group.state).toEqual(retained);
  const recovered = await group.read();
  expect(recovered.threads).toEqual(first.threads.map(row =>
    row.id === "1" ? expect.objectContaining({ id: "1", title: "new title" }) : row));
});

it("keeps the last complete pin group after a lost continuation and rebaselines on reconnect", async () => {
  const group = mountedGroup(104);
  const first = await group.read();
  group.edit("missed");
  await expect(group.read({ getNavigationQueryPage: async request => {
    const page = await group.backend.getNavigationQueryPage(request);
    if (request.cursor) throw new Error("lost continuation");
    return page;
  } })).rejects.toThrow("lost continuation");
  group.edit("latest");
  const latest = await group.read();
  expect(latest.threads).toEqual(first.threads.map(row =>
    row.id === "1" ? expect.objectContaining({ id: "1", title: "latest" }) : row));
  expect(group.results.slice(-2).map(page => page.entries.length)).toEqual([1, 0]);
  for (let i = 0; i < 2; i++) {
    expect(group.results[i + 4]!.ownerPagePatch?.base).toBe(group.results[i]!.ownerPagePatch!.token);
  }
  group.reconnect();
  group.edit("replacement");
  await group.read();
  expect(group.results.slice(-2).map(page => page.entries.length)).toEqual([100, 4]);
});

it("can use the previous complete page when a mounted group grows past the page limit", async () => {
  const f = fixture(100);
  const viewer = f.connect("viewer");
  const state: PinnedNavigationReadState = new Map();
  const read = () => readFederationPinnedSnapshot(viewer.backend, ["codex:0"], {}, state, true);
  for (let i = 1; i < 100; i++) f.threads[i] = { ...f.threads[i]!, parentThreadId: "0", parentThreadBackend: "codex" };
  f.publish();
  await read();
  f.threads.push({ ...f.threads[1]!, id: "new" });
  f.publish();
  expect((await read()).threads).toHaveLength(101);
  expect(viewer.results[1]!.complete).toBe(false);
  expect(viewer.results[1]!.ownerPagePatch?.base).toBe(viewer.results[0]!.ownerPagePatch!.token);
  expect(viewer.results[2]!.ownerPagePatch).toEqual({ token: expect.any(String) });
});

it.each([false, true])("repairs an invalid pin delta at most once (bad replacement %s)", async badReplacement => {
  const group = mountedGroup(8);
  await group.read();
  group.edit("changed");
  const sent: FederationNavigationPageRequest[] = [];
  const read = group.read({ getNavigationQueryPage: async request => {
    sent.push(request);
    const wire = await group.backend.getNavigationQueryPage(request);
    if (sent.length === 2 && !badReplacement) return wire;
    return { ...wire, ownerPagePatch: { ...wire.ownerPagePatch!, slots: { 0: 1000 } } };
  } });
  if (badReplacement) await expect(read).rejects.toThrow("invalid page patch");
  else expect((await read).threads.find(row => row.id === "1")?.title).toBe("changed");
  expect(sent).toHaveLength(2);
  expect(sent[0]!.ownerPageBase).toBeTruthy();
  expect(sent[1]!.ownerPageBase).toBe("");
  expect(sent[1]).not.toHaveProperty("completeBaselineRevision");
  expect(group.requests()).toBe(3);
});

it("charges the invalid pin reply against the original deadline before requesting a repair", async () => {
  const clock = createSimulatedClock();
  try {
    const group = mountedGroup(8);
    await group.read();
    group.edit("late");
    await expect(group.read({ getNavigationQueryPage: async request => {
      const wire = await group.backend.getNavigationQueryPage(request);
      clock.advance(50);
      return { ...wire, ownerPagePatch: { ...wire.ownerPagePatch!, slots: { 0: 1000 } } };
    } }, clock.now() + 50)).rejects.toThrow("page/deadline budget");
    expect(group.requests()).toBe(2);
  } finally {
    clock.restore();
  }
});

it("keeps the viewer's confirmed base through a lost pin reply", async () => {
  const group = mountedGroup(8);
  await group.read();
  group.edit("missed");
  await expect(group.read({ getNavigationQueryPage: async request => {
    await group.backend.getNavigationQueryPage(request);
    throw new Error("lost");
  } })).rejects.toThrow("lost");
  group.edit("latest");
  const latest = await group.read();
  expect(latest.threads.find(row => row.id === "1")?.title).toBe("latest");
  expect(group.results[2]!.entries).toHaveLength(1);
});

it("converges after reordered, repeated and lost refreshes without replaying stable siblings", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.nat(5), { minLength: 1, maxLength: 5 }), fc.boolean(),
    async (scheduler, picks, replace) => {
      const clock = createSimulatedClock();
      try {
        let scheduleRead: (() => Promise<void>) | undefined;
        const group = mountedGroup(6, true, async () => { await scheduleRead?.(); });
        const first = await group.read();
        const notices = new SimulatedEnvelopeQueue<number>();
        picks.forEach((_, index) => notices.enqueue(index));
        for (const pick of picks) {
          clock.jump(pick % 2 ? -50 : 100);
          const edit = pick % 2 ? notices.peek(pick) : notices.take(pick);
          group.edit("edit-" + edit);
          let expected = "";
          let title = "edit-" + edit;
          scheduleRead = async () => {
            await scheduler.schedule(Promise.resolve(), "owner snapshot");
            expected = title;
          };
          const next = group.read({ getNavigationQueryPage: async request => {
            await scheduler.schedule(Promise.resolve(), "request");
            const page = await group.backend.getNavigationQueryPage(request);
            await scheduler.schedule(Promise.resolve(), "reply");
            if (pick === 0) throw new Error("lost");
            return page;
          } }).catch(error => {
            if (error.message !== "lost") throw error;
            return undefined;
          });
          const invalidate = scheduler.schedule(Promise.resolve(), "invalidation").then(() => {
            title = "interleaved";
            group.edit(title);
          });
          let done = false;
          const settled = Promise.all([next, invalidate]).finally(() => { done = true; });
          await drainSchedulerUntil(scheduler, () => done);
          const [result] = await settled;
          if (pick === 0) expect(result).toBeUndefined();
          else expect(result!.threads.find(row => row.id === "1")?.title).toBe(expected);
          expect(group.results.at(-1)!.entries.length).toBeLessThanOrEqual(1);
        }
        scheduleRead = undefined;
        if (replace) group.reconnect();
        group.edit("final");
        const last = await group.read();
        expect(last.threads).toEqual(first.threads.map(row => row.id === "1" ? expect.objectContaining({ id: "1", title: "final" }) : row));
        expect(group.results.at(-1)!.entries).toHaveLength(replace ? 6 : 1);
      } finally {
        clock.restore();
      }
    }), { numRuns: dstRunCount(4) });
});

function directoryFixture(groups: number, size: number, beforeIndex?: () => Promise<void>) {
  const f = fixture(groups * size, beforeIndex);
  const demand = new Map<string, NavigationQueryRequest>();
  for (let i = 0; i < groups; i++) {
    const key = "directory:/project-" + i;
    const threadKeys = Array.from({ length: size }, (_, j) => "codex:" + (i * size + j));
    f.directories.push({ key, path: "/project-" + i, label: key, kind: "directory", threadKeys, needsAttentionCount: 0 });
    demand.set(key, { ...request(2), inventory: "owner", query: { kind: "directory", directoryKey: key } });
  }
  f.publish();
  return { ...f, demand };
}

async function directoryBurst(groups: number, size: number, edits: number) {
  const f = directoryFixture(groups, size);
  const viewer = f.connect("viewer");
  const window = new NavigationWindowQueries(viewer.windowApi);
  try {
    const ready = Promise.withResolvers<void>();
    window.subscribe(() => {
      const resources = [...window.getSnapshot().resources.values()];
      if (resources.length === groups && resources.every(r => r.state.page && !r.loading)) ready.resolve();
    });
    window.setDemand(f.demand);
    await ready.promise;
    const cold = viewer.requests();
    for (let i = 0; i < edits; i++) {
      const group = i % groups;
      const current = window.getSnapshot().resources.get("directory:/project-" + group)!.state.page!;
      const index = Number(current.entries[0]!.row.id);
      f.threads[index] = { ...f.threads[index]!, title: "Edit " + i };
      f.publish();
      window.invalidate(undefined, [target], { backend: "codex", federationTarget: target,
        notification: { method: "navigation/invalidated", params: { sourceMethod: "thread/name/updated", threadId: String(index) } } });
      await window.refresh(undefined, [target], true);
      const page = window.getSnapshot().resources.get("directory:/project-" + group)!.state.page!;
      expect(page.entries.find(entry => entry.row.id === String(index))?.row.title).toBe("Edit " + i);
    }
    const replies = viewer.results.slice(cold);
    const ipc = viewer.ipc.slice(cold);
    return { calls: replies.length, bytes: replies.reduce((total, page) => total + Buffer.byteLength(JSON.stringify(page)), 0),
      ipcKeys: ipc.reduce((total, page) => total + (page.metadataDependencies?.threadKeys.length ?? 0), 0),
      repeatedKeys: replies.reduce((total, page) => total + (page.metadataDependencies?.threadKeys.length ?? 0), 0) };
  } finally { window.dispose(); }
}

it("one unscoped remote row edit reads only the owning directory and reuses unchanged dependencies", async () => {
  const result = await directoryBurst(8, 16, 2);
  expect(result.calls).toBe(2);
  expect(result.repeatedKeys).toBe(0);
  expect(result.ipcKeys).toBe(0);
});

it("restores an empty directory's dependencies only from the matching renderer page", async () => {
  const f = directoryFixture(1, 8);
  const raw = await f.fresh(f.demand.get("directory:/project-0")!);
  const page = { ...raw, entries: [], remoteOwner: { instanceId: "owner", instanceLabel: "Owner" } };
  const ipc = new NavigationWindowPageDeltas();
  const first = expandNavigationRemoteOwner(ipc.encode("window", "", page));
  const base = first.windowPagePatch!.token;
  const other = ipc.encode("other", base, page);
  expect(other.metadataDependencies).toEqual(raw.metadataDependencies);
  const next = expandNavigationRemoteOwner(ipc.encode("window", base, page));
  expect(next.metadataDependencies).toBeUndefined();
  expect(expandWindowNavigationPage(next, first, base)).toEqual(expandNavigationRemoteOwner(page));
  expect(expandWindowNavigationPage(next, first, "stale")).toBeUndefined();
  expect(expandWindowNavigationPage(next, { ...first, metadataDependencies: undefined }, base)).toBeUndefined();
  const changed = { ...raw.metadataDependencies!, threadKeys: raw.metadataDependencies!.threadKeys.slice(1) };
  const replacement = ipc.encode("window", next.windowPagePatch!.token, { ...page, metadataDependencies: changed });
  expect(replacement.metadataDependencies).toEqual(changed);
  expect(replacement.windowPagePatch?.metadataUnchanged).toBeUndefined();
});

it("distinguishes identical rows with different order keys or directory dependencies", async () => {
  const f = directoryFixture(1, 16);
  const query = f.demand.get("directory:/project-0")!;
  const page = await f.fresh(query);
  const encoder = new FederationNavigationPageDeltas();
  const connection = {};
  const cache = new RemoteNavigationPageBaselines();
  const read = (current: NavigationQueryPage) => cache.read(query, async sent =>
    encoder.encode("viewer", connection, sent, current), true);
  const reordered = { ...page, entries: page.entries.map(entry => ({ ...entry, orderKey: "new-" + entry.orderKey })) };
  const changed = { ...page, metadataDependencies: { ...page.metadataDependencies!,
    threadKeys: page.metadataDependencies!.threadKeys.slice(0, -1) } };
  // A stale token for the original would acknowledge the wrong content on the way back.
  for (const current of [page, reordered, page, changed, page]) {
    expect(await read(current)).toEqual(current);
  }
});

it("resends directory metadata when membership changes, even outside the visible page", async () => {
  const f = directoryFixture(1, 16);
  const viewer = f.connect("viewer");
  const query = f.demand.get("directory:/project-0")!;
  const first = await viewer.read(query);
  const second = await viewer.read(query);
  expect(first.metadataDependencies?.threadKeys).toHaveLength(16);
  expect(second.metadataDependencies).toEqual(first.metadataDependencies);
  expect(viewer.results[1]!.metadataDependencies).toBeUndefined();
  f.directories[0] = { ...f.directories[0]!, threadKeys: f.directories[0]!.threadKeys.slice(0, -1) };
  f.publish();
  const changed = await viewer.read(query);
  expect(changed.metadataDependencies?.threadKeys).toHaveLength(15);
  expect(viewer.results[2]!.metadataDependencies).toEqual(changed.metadataDependencies);
});

it("keeps proofs inline for an old viewer, restores missing bases once and clears withdrawn proofs", async () => {
  const f = directoryFixture(1, 8);
  const query = f.demand.get("directory:/project-0")!;
  const viewer = f.connect("viewer");
  const first = await viewer.raw({ ...query, ownerPageBase: "" });
  const old = await viewer.raw({ ...query, ownerPageBase: first.ownerPagePatch!.token });
  expect(old.metadataDependencies).toEqual(first.metadataDependencies);
  expect(old.ownerPagePatch?.metadataUnchanged).toBeUndefined();
  const cache = new RemoteNavigationPageBaselines();
  await cache.read(query, viewer.raw, true);
  let calls = 0;
  const repaired = await cache.read(query, async sent => {
    const wire = await viewer.raw(sent);
    if (++calls === 1) {
      expect(wire.ownerPagePatch?.metadataUnchanged).toBe(true);
      return { ...wire, ownerPagePatch: { ...wire.ownerPagePatch!, base: "stale" } };
    }
    expect(sent.ownerPageBase).toBe("");
    expect(sent.reuseOwnerMetadata).toBeUndefined();
    return wire;
  }, true);
  expect(calls).toBe(2);
  expect(repaired.metadataDependencies).toEqual(first.metadataDependencies);
  f.publish("degraded");
  expect((await cache.read(query, viewer.raw, true)).metadataDependencies).toBeUndefined();
});

it("keeps off-page membership authoritative across overlapping replies and reconnects", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(), async (scheduler, reconnect) => {
    let scheduled = false;
    const f = directoryFixture(1, 8, async () => {
      if (scheduled) await scheduler.schedule(Promise.resolve(), "index");
    });
    const query = f.demand.get("directory:/project-0")!;
    const viewer = f.connect("viewer");
    const cache = new RemoteNavigationPageBaselines();
    const held = await cache.read(query, viewer.raw, true);
    const members = f.directories[0]!.threadKeys;
    const load = async (request: FederationNavigationPageRequest) => {
      await scheduler.schedule(Promise.resolve(), "send");
      const reply = await viewer.raw(request);
      await scheduler.schedule(Promise.resolve(), "deliver");
      return reply;
    };
    scheduled = true;
    const pending = cache.read(query, load, true);
    const next = scheduler.schedule(Promise.resolve(), "membership").then(() => {
      f.directories[0] = { ...f.directories[0]!, threadKeys: members.slice(0, -1) };
      f.publish();
      if (reconnect) viewer.reconnect();
      return cache.read(query, load, true);
    });
    let done = false;
    const settled = Promise.all([pending, next]).finally(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    const [older, newer] = await settled;
    scheduled = false;
    const expected = (await f.fresh(query)).metadataDependencies;
    expect([held.metadataDependencies, expected]).toContainEqual(older.metadataDependencies);
    expect(newer.metadataDependencies).toEqual(expected);
    expect((await cache.read(query, viewer.raw, true)).metadataDependencies).toEqual(expected);
  }), { numRuns: dstRunCount(4) });
});

it("keeps the accepted directory delta when an older request reaches the owner last", async () => {
  const f = directoryFixture(1, 8);
  const query = f.demand.get("directory:/project-0")!;
  const viewer = f.connect("viewer");
  const cache = new RemoteNavigationPageBaselines();
  await cache.read(query, viewer.raw, true);
  const gate = Promise.withResolvers<void>();
  const older = cache.read(query, async sent => {
    await gate.promise;
    return viewer.raw(sent);
  }, true);
  const accepted = await cache.read(query, viewer.raw, true);
  const index = Number(accepted.entries[0]!.row.id);
  f.threads[index] = { ...f.threads[index]!, title: "new title" };
  f.publish();
  gate.resolve();
  await older;
  const latest = await cache.read(query, viewer.raw, true);
  expect(latest.entries[0]!.row.title).toBe("new title");
  expect(viewer.results.at(-1)!.entries).toHaveLength(1);
  expect(viewer.results.at(-1)!.metadataDependencies).toBeUndefined();
});

it("keeps a usable baseline after overlapping reads in either delivery order or a lost reply", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.integer({ min: -1, max: 1 }), async (scheduler, loss) => {
    let scheduled = false;
    const f = directoryFixture(1, 8, async () => {
      if (scheduled) await scheduler.schedule(Promise.resolve(), "owner index");
    });
    const query = f.demand.get("directory:/project-0")!;
    const viewer = f.connect("viewer");
    const cache = new RemoteNavigationPageBaselines();
    const start = await cache.read(query, viewer.raw, true);
    const index = Number(start.entries[0]!.row.id);
    const edit = (title: string) => {
      f.threads[index] = { ...f.threads[index]!, title };
      f.publish();
    };
    scheduled = true;
    const reads = [0, 1].map(i => cache.read(query, async sent => {
      await scheduler.schedule(Promise.resolve(), "request " + i);
      const wire = await viewer.raw(sent);
      await scheduler.schedule(Promise.resolve(), "reply " + i);
      if (loss === i) throw new Error("lost reply");
      return wire;
    }, true).catch(error => {
      if (error.message !== "lost reply") throw error;
    }));
    let done = false;
    const settled = Promise.all([...reads, scheduler.schedule(Promise.resolve(), "edit").then(() => edit("during"))])
      .finally(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    await settled;
    scheduled = false;
    edit("final");
    const page = await cache.read(query, viewer.raw, true);
    expect(page.entries).toEqual((await f.fresh(query)).entries);
    expect(page.metadataDependencies).toEqual(start.metadataDependencies);
    expect(viewer.results.at(-1)!.entries).toHaveLength(1);
    expect(viewer.results.at(-1)!.metadataDependencies).toBeUndefined();
  }), { numRuns: dstRunCount(3) });
});
