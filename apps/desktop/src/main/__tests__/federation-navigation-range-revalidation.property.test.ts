import fc from "fast-check";
import { expect, it } from "vitest";
import { FEDERATION_CAPABILITIES } from "@pwragent/shared/contracts/federation";
import {
  NAVIGATION_QUERY_MAX_RESULT_BYTES,
  type FederationNavigationPageRequest,
  type FederationNavigationPageResult,
  type NavigationQueryPage,
  type NavigationQueryRequest,
} from "@pwragent/shared/contracts/navigation";
import { createNavigationQuerySnapshot, type NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import { NavigationQueryStore } from "@pwragent/owner-core/navigation-query-store";
import { expandNavigationRemoteOwner } from "@pwragent/shared/navigation-remote-owner";
import { FEDERATION_BACKEND_METHOD_CAPABILITIES, FederationRemoteBackendClient } from "../federation/federation-backend-bridge";
import { registerNavigationBackendHandlers } from "../federation/federation-navigation-handlers";
import { FederationRouter } from "../federation/federation-router";
import { FederationRpcEndpoint, type FederationRpcRequestOptions } from "../federation/federation-rpc";
import { navigationRequestForOwner } from "../federation/federation-navigation-query";
import { RemoteNavigationPageBaselines } from "../federation/remote-navigation-page-baselines";
import { type NavigationBaselineCache, ownerPageKey } from "../federation/federation-navigation-page-deltas";
import { readFederationPinnedSnapshot, type PinnedNavigationReadState } from "../federation/federation-collection-client";
import { NavigationWindowPageDeltas } from "../app-server/navigation-window-page-deltas";
import { NavigationWindowQueries } from "../../renderer/src/lib/navigation-window-queries";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

// A viewer revalidating a retained remote range after one owner edit. Each
// counter is measured at the RPC boundary: requests sent, and the JSON bytes
// and rows of owner results, excluding envelopes, encryption and relays.

const target = { scope: "remote" as const, instanceId: "owner" };
const RANGE = "navigation_range_revalidation_v1";

type Read = (request: NavigationQueryRequest) => Promise<NavigationQueryPage>;

function rows(page: NavigationQueryPage): number {
  return page.entries.length + (page.directories?.length ?? 0) + (page.modelGroups?.length ?? 0);
}

function request(pageSize: number, cursor?: string): NavigationQueryRequest {
  return { protocol: 2, consumer: "main-sidebar", federationTarget: target, query: { kind: "lens", lens: "inbox" }, pageSize,
    ...(cursor ? { cursor, readReason: "continuation" as const } : {}) };
}

/** Follows each page's own cursor, as the renderer restores a displayed range. */
async function walk(read: Read, depth: number, pageSize = 50): Promise<NavigationQueryPage[]> {
  const pages: NavigationQueryPage[] = [];
  let next = request(pageSize);
  for (;;) {
    const page = await read(next);
    pages.push(page);
    if (!page.nextCursor || pages.reduce((total, held) => total + rows(held), 0) >= depth) return pages;
    next = request(pageSize, page.nextCursor);
  }
}

/** A fresh owner issues its own cursors, generation and epoch for the same projection. */
function contents(pages: NavigationQueryPage[]) {
  return pages.map(({ generation: _generation, ownerEpoch: _epoch, nextCursor, ...page }) => ({ ...page, more: Boolean(nextCursor) }));
}

function owner(inventory: number, titleBytes = 0, remote = target) {
  const threads: NavigationQueryIndex["threads"] = Array.from({ length: inventory }, (_, i) => ({
    id: String(i), source: "codex", title: `Thread ${i}` + "x".repeat(titleBytes), titleSource: "explicit",
    linkedDirectories: [], updatedAt: inventory - i, createdAt: 1, inbox: { inInbox: true },
  }));
  let coverage: "complete" | "degraded" = "complete";
  const snapshot = () => createNavigationQuerySnapshot({ threads: [...threads], directories: [], coverage: { state: coverage } });
  let index = snapshot();
  let store = new NavigationQueryStore();
  const state = { permitted: true };
  const hooks: { ownerRead?: (request: NavigationQueryRequest) => Promise<void> | void } = {};
  const router = new FederationRouter({ localInstanceId: remote.instanceId, methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES });
  registerNavigationBackendHandlers({ router, sidebarAuthority: () => () => state.permitted, backend: {
    getNavigationQueryPage: async (query, options) => {
      await hooks.ownerRead?.(query);
      return store.readPage({ request: query, scopeKey: options!.requesterInstanceId!, incremental: true, loadIndex: async () => index });
    },
  } });

  function connect(viewer = "viewer", options: { ownerRange?: boolean; viewerRange?: boolean; maxEntries?: number } = {}) {
    const traffic = { rpcs: 0, requestBytes: 0, bytes: 0, rows: 0 };
    const sent: FederationNavigationPageRequest[] = [];
    const results: FederationNavigationPageResult[] = [];
    const rpc = new FederationRpcEndpoint({ localInstanceId: viewer, remoteInstanceId: remote.instanceId,
      sendEnvelope: (frame) => {
        const envelope = JSON.parse(JSON.stringify(frame));
        if (envelope.kind === "request") {
          traffic.rpcs++;
          traffic.requestBytes += Buffer.byteLength(JSON.stringify(envelope.params));
          sent.push(envelope.params);
        }
        void router.routeEnvelope({ envelope, sourcePeerId: viewer });
      } });
    let ownerRange = options.ownerRange ?? true;
    const reconnect = (range = ownerRange) => {
      ownerRange = range;
      router.registerConnection({ peerId: viewer, capabilities: FEDERATION_CAPABILITIES.filter(cap => ownerRange || cap !== RANGE),
        sendEnvelope: (frame) => {
          const wire = JSON.parse(JSON.stringify(frame));
          if (wire.kind === "response" && wire.result) {
            const result = wire.result as FederationNavigationPageResult;
            results.push(result);
            traffic.bytes += Buffer.byteLength(JSON.stringify(result));
            traffic.rows += rows(result) + (result.ownerRangePages ?? []).reduce((total, page) => total + rows(page), 0);
          }
          rpc.receiveEnvelope(wire);
        } });
    };
    reconnect();
    const backend = new FederationRemoteBackendClient(rpc);
    let cache = new RemoteNavigationPageBaselines(undefined, options.maxEntries);
    const raw = (sentRequest: FederationNavigationPageRequest, rpcOptions?: FederationRpcRequestOptions) =>
      backend.getNavigationQueryPage(navigationRequestForOwner(sentRequest, remote), rpcOptions);
    const flags = { range: options.viewerRange ?? true };
    const read: Read = (query) => cache.read(query, raw, true, flags.range);
    const clear = () => {
      traffic.rpcs = traffic.requestBytes = traffic.bytes = traffic.rows = 0;
      sent.length = results.length = 0;
    };
    return { traffic, sent, results, raw, read, reconnect, clear, flags,
      cache: () => cache, evict: () => { cache = new RemoteNavigationPageBaselines(undefined, options.maxEntries); } };
  }

  async function fresh(depth: number, pageSize = 50) {
    const oracle = new NavigationQueryStore();
    return walk((query) => oracle.readPage({ request: navigationRequestForOwner(query, remote), scopeKey: "oracle",
      incremental: true, loadIndex: async () => index }), depth, pageSize);
  }

  return {
    threads, state, hooks, connect, fresh,
    publish: (next = coverage) => { coverage = next; index = snapshot(); },
    restart: () => { store = new NavigationQueryStore(); },
    rename: (i: number, title: string) => { threads[i] = { ...threads[i]!, title }; index = snapshot(); },
  };
}

async function editedWalk(inventory: number, range: boolean, pageSize = 50) {
  const o = owner(inventory);
  const viewer = o.connect("viewer", { viewerRange: range });
  await walk(viewer.read, inventory, pageSize);
  const cold = { ...viewer.traffic };
  viewer.clear();
  o.rename(Math.floor(inventory / 3), "changed at the owner");
  const pages = await walk(viewer.read, inventory, pageSize);
  expect(contents(pages)).toEqual(contents(await o.fresh(inventory, pageSize)));
  return { cold, edited: { ...viewer.traffic }, results: viewer.results, sent: viewer.sent };
}

it("revalidates an expanded 400-row range after one edit in one owner reply, not one per 50-row page", async () => {
  const pageByPage = await editedWalk(400, false);
  const ranged = await editedWalk(400, true);
  expect(pageByPage.edited.rpcs).toBe(8);
  expect(ranged.edited.rpcs).toBe(1);
  // Both send only the changed row.
  expect(pageByPage.edited.rows).toBe(1);
  expect(ranged.edited.rows).toBe(1);
  // Unchanged pages inherit the head's generation-wide fields, in both directions.
  expect(ranged.edited.bytes).toBeLessThan(pageByPage.edited.bytes * 0.7);
  expect(ranged.edited.requestBytes).toBeLessThan(pageByPage.edited.requestBytes / 4);
  expect(ranged.results[0]!.ownerRangePages!.every(page => page.ownerPagePatch?.inherit && !page.queryKey)).toBe(true);
  expect(ranged.sent[0]!.ownerRange).toHaveLength(7);
  expect(ranged.results[0]!.ownerRangePages).toHaveLength(7);
  expect({ cold: ranged.cold, pageByPage: pageByPage.edited, ranged: ranged.edited }).toMatchSnapshot();
});

it("sends only the edited row to each viewer after 17 eight-page walks cross 128 owner keys", async () => {
  // Two rows per page exercise the same offsets cheaply. Mix both transports on one owner.
  const o = owner(16);
  const viewers = Array.from({ length: 17 }, (_, i) => o.connect(`viewer-${i}`, { viewerRange: i % 2 === 0 }));
  for (const viewer of viewers) {
    await walk(viewer.read, 16, 2);
    viewer.clear();
  }
  o.rename(11, "edited");
  const expected = contents(await o.fresh(16, 2));
  for (const viewer of viewers) {
    expect(contents(await walk(viewer.read, 16, 2))).toEqual(expected);
    expect(viewer.traffic.rpcs).toBe(viewer.flags.range ? 1 : 8);
  }
  expect(viewers.map(viewer => viewer.traffic.rows)).toEqual(viewers.map(() => 1));
});

it("sends one edited row across 65 pages shared by two owners and five window queries", async () => {
  // Thirteen tiny pages per walk fit both owners' fingerprint and viewer byte budgets.
  const cache = new RemoteNavigationPageBaselines();
  const peers = [2, 3].map((windows, i) => {
    const remote = { ...target, instanceId: `owner-${i}` };
    const o = owner(windows * 26, 0, remote);
    o.threads.forEach((thread, j) => { thread.title = `window${Math.floor(j / 26)} ${j}`; });
    o.publish();
    return { remote, windows, o, viewer: o.connect() };
  });
  async function refresh() {
    for (const { remote, windows, o, viewer } of peers) {
      for (let i = 0; i < windows; i++) {
        const query = { kind: "lens", lens: "inbox", filter: `window${i}` } as const;
        const pages = await walk(q => cache.read({ ...q, federationTarget: remote, query }, viewer.raw, true, true), 26, 2);
        expect(pages.flatMap(p => p.entries.map(e => e.row.title)))
          .toEqual(o.threads.slice(i * 26, (i + 1) * 26).map(t => t.title));
      }
    }
  }
  await refresh();
  for (const { viewer } of peers) viewer.clear();
  peers[0]!.o.rename(17, "window0 edited");
  await refresh();
  expect(peers.map(({ viewer }) => [viewer.traffic.rpcs, viewer.traffic.rows])).toEqual([[2, 1], [3, 0]]);
});

it("keeps cursor offsets while a second head is pending and then cancelled", async () => {
  const o = owner(8);
  const viewer = o.connect("viewer", { viewerRange: false });
  await walk(viewer.read, 8, 2);
  o.rename(5, "edited continuation");
  viewer.clear();
  const first = walk(viewer.read, 8, 2);
  const pending = Promise.withResolvers<FederationNavigationPageResult>();
  const second = viewer.cache().read(request(2), () => pending.promise, true);
  const pages = await first;
  pending.reject(new Error("cancelled"));
  await expect(second).rejects.toThrow("cancelled");
  expect(contents(pages)).toEqual(contents(await o.fresh(8, 2)));
  expect(viewer.traffic.rows).toBe(1);
});

it("retains a live walk across 128 unrelated heads on another owner", async () => {
  const o = owner(8);
  const viewer = o.connect();
  const remote = { ...target, instanceId: "other" };
  const other = owner(0, 0, remote).connect();
  const head = await viewer.read(request(2));
  for (let i = 0; i < 128; i++) {
    await viewer.cache().read({ ...request(2), federationTarget: remote,
      query: { kind: "lens", lens: "inbox", filter: String(i) } }, other.raw);
  }
  let page = head;
  while (page.nextCursor) page = await viewer.read(request(2, page.nextCursor));
  o.rename(5, "edited continuation");
  viewer.clear();
  expect(contents(await walk(viewer.read, 8, 2))).toEqual(contents(await o.fresh(8, 2)));
  expect([viewer.traffic.rpcs, viewer.traffic.rows]).toEqual([1, 1]);
});

it("releases a walk when its last cursor hint is evicted", async () => {
  const viewer = owner(2).connect();
  const cache = viewer.cache();
  const first = await viewer.raw({ ...request(1), ownerPageBase: "" });
  // Replay a two-page inventory under distinct owner scopes to fill the hint cache.
  for (let i = 0; i < 129; i++) {
    await cache.read({ ...request(1), federationTarget: { scope: "remote", instanceId: String(i) } }, async () => first, true);
  }
  expect(cache["walks"].size).toBe(128);
});

it.each(["head", "continuation"] as const)("keeps the latest completed range after a delayed %s reply", async part => {
  const o = owner(8);
  const viewer = o.connect();
  await walk(viewer.read, 8, 2);
  const cursor = part === "continuation" ? (await viewer.read(request(2))).nextCursor : undefined;
  const reply = Promise.withResolvers<FederationNavigationPageResult>();
  const sent = Promise.withResolvers<FederationNavigationPageRequest>();
  const delayed = viewer.cache().read(request(2, cursor), query => {
    sent.resolve(query);
    return reply.promise;
  }, true);
  const earlier = await viewer.raw(await sent.promise);
  o.rename(3, "new title");
  await walk(viewer.read, 8, 2);
  reply.resolve(earlier);
  await delayed;
  viewer.clear();
  expect(contents(await walk(viewer.read, 8, 2))).toEqual(contents(await o.fresh(8, 2)));
  expect(viewer.traffic.rpcs).toBe(1);
  expect(viewer.traffic.rows).toBe(0);
});

it("revalidates 65 two-page walks in one reply each even when every head arrives first", async () => {
  const cache = new RemoteNavigationPageBaselines();
  const peers = Array.from({ length: 13 }, (_, i) => {
    const remote = { ...target, instanceId: `owner-${i}` };
    const o = owner(10, 0, remote);
    o.threads.forEach((thread, j) => { thread.title = `group${Math.floor(j / 2)}: ${j}`; });
    o.publish();
    return { remote, o, viewer: o.connect() };
  });
  const windows = peers.flatMap(({ remote, o, viewer }) => Array.from({ length: 5 }, (_, i) => ({
    read: (cursor?: string) => cache.read({ ...request(1, cursor), federationTarget: remote,
      query: { kind: "lens", lens: "inbox", filter: `group${i}:` } }, viewer.raw, true, true),
    expected: () => o.threads.slice(i * 2, i * 2 + 2).map(t => t.title),
  })));
  async function refresh() {
    const heads: NavigationQueryPage[] = [];
    for (const w of windows) heads.push(await w.read());
    for (const [i, w] of windows.entries()) {
      const head = heads[i]!;
      const tail = await w.read(head.nextCursor);
      expect([head.entries[0]!.row.title, tail.entries[0]!.row.title]).toEqual(w.expected());
    }
  }
  await refresh();
  peers[0]!.o.rename(1, "group0: edited");
  for (const { viewer } of peers) viewer.clear();
  await refresh();
  expect(peers.reduce((sum, p) => sum + p.viewer.traffic.rows, 0)).toBe(1);
  expect(peers.reduce((sum, p) => sum + p.viewer.traffic.rpcs, 0)).toBe(65);
});

// A range sends only new or edited rows, regardless of how many page boundaries shift.
it("budgets reorder, membership and insertion changes across a retained 400-row range", async () => {
  const changes = {
    "title edit": (o: ReturnType<typeof owner>) => o.rename(350, "renamed"),
    "row 350 moves to the top": (o: ReturnType<typeof owner>) => { o.threads[350] = { ...o.threads[350]!, updatedAt: 1_000 }; },
    "row 10 is removed": (o: ReturnType<typeof owner>) => { o.threads.splice(10, 1); },
    "new row at the top": (o: ReturnType<typeof owner>) => { o.threads.push({ ...o.threads[0]!, id: "new", updatedAt: 1_000 }); },
  };
  const measured: Record<string, Record<string, number>> = {};
  for (const [name, change] of Object.entries(changes)) {
    for (const range of [false, true]) {
      const o = owner(400);
      const viewer = o.connect("viewer", { viewerRange: range });
      await walk(viewer.read, 400);
      change(o);
      o.publish();
      viewer.clear();
      const pages = await walk(viewer.read, 400);
      expect(contents(pages)).toEqual(contents(await o.fresh(400)));
      measured[`${name} (${range ? "range" : "page by page"})`] = { ...viewer.traffic };
    }
  }
  expect(measured).toMatchSnapshot();
  expect(Object.fromEntries(Object.entries(measured)
    .filter(([name]) => name.endsWith("(range)"))
    .map(([name, traffic]) => [name, [traffic.rpcs, traffic.rows]]))).toEqual({
    "title edit (range)": [1, 1],
    "row 350 moves to the top (range)": [1, 1],
    "row 10 is removed (range)": [1, 0],
    "new row at the top (range)": [1, 1],
  });
});

it("keeps one RPC per revalidation as the retained range grows to the batch limit", async () => {
  const counts: Record<number, [number, number]> = {};
  for (const inventory of [100, 200, 400, 800]) {
    const [before, after] = [await editedWalk(inventory, false), await editedWalk(inventory, true)];
    counts[inventory] = [before.edited.rpcs, after.edited.rpcs];
  }
  expect(counts).toEqual({ 100: [2, 1], 200: [4, 1], 400: [8, 1], 800: [16, 1] });
});

it("restores an expanded renderer window after one remote edit in one owner reply", async () => {
  const measure = async (range: boolean) => {
    const o = owner(400);
    const viewer = o.connect("viewer", { viewerRange: range });
    const deltas = new NavigationWindowPageDeltas();
    const window = new NavigationWindowQueries({ getNavigationQueryPage: async (query: NavigationQueryRequest, consumerId?: string) => {
      const page = await viewer.read(query);
      const mounted = { ...page, remoteOwner: { instanceId: "owner", instanceLabel: "Owner" } };
      return expandNavigationRemoteOwner(deltas.encode(consumerId ?? "viewer", query.windowPageBase ?? "", mounted));
    } });
    const displayed = () => window.getSnapshot().resources.get("inbox")!.state.page!.entries.map(entry => [entry.row.id, entry.row.title]);
    try {
      window.setDemand(new Map([["inbox", request(50)]]));
      await window.refresh();
      for (let i = 0; i < 4; i++) await window.loadMore("inbox");
      expect(displayed()).toHaveLength(400);
      viewer.clear();
      o.rename(301, "changed at the owner");
      window.invalidate(undefined, [target], { backend: "codex", federationTarget: target,
        notification: { method: "navigation/invalidated", params: { sourceMethod: "thread/name/updated", threadId: "301" } } });
      await window.refresh(undefined, [target], true);
      expect(displayed()).toEqual(o.threads.map(row => [row.id, row.title]));
      return { ...viewer.traffic };
    } finally { window.dispose(); }
  };
  const [pageByPage, ranged] = [await measure(false), await measure(true)];
  expect(pageByPage.rpcs).toBe(5);
  expect(ranged.rpcs).toBe(1);
  expect([pageByPage.rows, ranged.rows]).toEqual([1, 1]);
});

it("serves a fresh owner projection through generated edits, reorders, membership and lifecycle changes", async () => {
  const edits = ["rename", "promote", "insert", "remove", "unread", "coverage", "restart", "reconnect", "evict",
    "revoke", "revoke-during-range", "legacy-owner", "legacy-viewer", "shorter", "page-size"] as const;
  await fc.assert(fc.asyncProperty(fc.array(fc.tuple(fc.nat(239), fc.constantFrom(...edits)), { minLength: 4, maxLength: 9 }),
    async (ops) => {
      const o = owner(240);
      const viewer = o.connect();
      let depth = 240;
      let pageSize = 50;
      await walk(viewer.read, depth, pageSize);
      for (const [step, [pick, edit]] of ops.entries()) {
        const i = pick % o.threads.length;
        const row = o.threads[i]!;
        if (edit === "rename") o.threads[i] = { ...row, title: `revision ${step}` };
        else if (edit === "promote") o.threads[i] = { ...row, updatedAt: 1_000 + step };
        else if (edit === "insert") o.threads.push({ ...row, id: `inserted-${step}`, updatedAt: 1_000 + step });
        else if (edit === "remove") o.threads.splice(i, 1);
        else if (edit === "unread") o.threads[i] = { ...row, inbox: { inInbox: !row.inbox?.inInbox } };
        else if (edit === "restart") o.restart();
        else if (edit === "reconnect") viewer.reconnect();
        else if (edit === "evict") viewer.evict();
        else if (edit === "legacy-owner") viewer.reconnect(false);
        else if (edit === "legacy-viewer") viewer.flags.range = false;
        else if (edit === "shorter") depth = 120;
        else if (edit === "page-size") pageSize = pageSize === 50 ? 100 : 50;
        o.publish(edit === "coverage" ? "degraded" : "complete");
        viewer.clear();
        if (edit === "revoke" || edit === "revoke-during-range") {
          if (edit === "revoke") o.state.permitted = false;
          // Withdraw the grant once the owner has authorized the head and starts its own walk.
          else o.hooks.ownerRead = (query) => { if (query.cursor) o.state.permitted = false; };
          await expect(walk(viewer.read, depth, pageSize)).rejects.toThrow(/permission withdrawn/);
          // No page left the owner with the rejected reply.
          expect(viewer.results).toEqual([]);
          o.state.permitted = true;
          o.hooks.ownerRead = undefined;
          viewer.clear();
        }
        const pages = await walk(viewer.read, depth, pageSize);
        expect(contents(pages)).toEqual(contents(await o.fresh(depth, pageSize)));
        expect(new Set(pages.map(page => page.generation)).size).toBe(1);
        for (const reply of viewer.results) expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(NAVIGATION_QUERY_MAX_RESULT_BYTES);
        // Every walk records its steps. Only the next walk with the same page
        // size and both grants reuses them. A new final page can cost one more
        // read, never one per page.
        if (viewer.flags.range && !["legacy-owner", "evict", "page-size"].includes(edit)) {
          expect(viewer.traffic.rpcs).toBeLessThanOrEqual(2);
        }
        if (!viewer.flags.range) expect(viewer.sent.every(sent => !sent.ownerRange)).toBe(true);
        if (edit === "legacy-owner") expect(viewer.results.every(reply => !reply.ownerRangePages)).toBe(true);
        if (edit === "legacy-owner") viewer.reconnect(true);
        if (edit === "legacy-viewer") viewer.flags.range = true;
      }
    }), { numRuns: dstRunCount(4) });
});

it("rejects the whole reply when the owner withdraws the grant during its own walk", async () => {
  const o = owner(400);
  const viewer = o.connect();
  await walk(viewer.read, 400);
  o.rename(300, "after revocation");
  viewer.clear();
  let reads = 0;
  // The head is authorized and read. The grant ends while the owner reads its third continuation.
  o.hooks.ownerRead = (query) => { if (query.cursor && ++reads === 3) o.state.permitted = false; };
  await expect(walk(viewer.read, 400)).rejects.toThrow(/permission withdrawn/);
  expect([viewer.traffic.rpcs, viewer.results.length, reads]).toEqual([1, 0, 3]);
  o.hooks.ownerRead = undefined;
  o.state.permitted = true;
  viewer.clear();
  const pages = await walk(viewer.read, 400);
  expect(contents(pages)).toEqual(contents(await o.fresh(400)));
  expect(viewer.traffic.rpcs).toBe(1);
});

it.each([
  ["reordered", (pages: FederationNavigationPageResult[]) => [pages[1]!, pages[0]!, ...pages.slice(2)]],
  ["from another generation", (pages: FederationNavigationPageResult[]) =>
    // Bit 2 is the generation. Carry another one explicitly, inheriting the rest.
    [pages[0]!, { ...pages[1]!, ownerPagePatch: { ...pages[1]!.ownerPagePatch!, inherit: pages[1]!.ownerPagePatch!.inherit! & ~(1 << 2) },
      generation: "other" }, ...pages.slice(2)]],
  ["inheriting a field it carries", (pages: FederationNavigationPageResult[]) =>
    [pages[0]!, { ...pages[1]!, queryKey: "forged" }, ...pages.slice(2)]],
  ["inheriting a field the head lacks", (pages: FederationNavigationPageResult[]) =>
    [pages[0]!, { ...pages[1]!, ownerPagePatch: { ...pages[1]!.ownerPagePatch!, inherit: pages[1]!.ownerPagePatch!.inherit! | (1 << 17) } }, ...pages.slice(2)]],
  ["beyond the offered bases", (pages: FederationNavigationPageResult[]) => [...pages, pages.at(-1)!]],
] as const)("reads the owner for a batched page %s", async (_case, tamper) => {
  const o = owner(400);
  const viewer = o.connect();
  await walk(viewer.read, 400);
  o.rename(320, "tampered batch");
  viewer.clear();
  const read: Read = (query) => viewer.cache().read(query, async (sent) => {
    const reply = await viewer.raw(sent);
    return reply.ownerRangePages ? { ...reply, ownerRangePages: tamper(reply.ownerRangePages) } : reply;
  }, true, true);
  const pages = await walk(read, 400);
  expect(contents(pages)).toEqual(contents(await o.fresh(400)));
  expect(new Set(pages.map(page => page.generation)).size).toBe(1);
  // Pages before the first bad one are used. The rest are read, never assumed.
  const expected = _case === "beyond the offered bases" ? 1 : _case === "reordered" ? 8 : 7;
  expect(viewer.traffic.rpcs).toBe(expected);
});

it.each(["wrong slot", "wrong base", "outside range", "wrong order key", "extra reference", "stale patch"])(
  "reads the owner for a batched page with a bad cross-page reference (%s)", async (fault) => {
    const o = owner(12);
    const viewer = o.connect();
    await walk(viewer.read, 12, 3);
    o.threads[10] = { ...o.threads[10]!, updatedAt: 1_000 };
    o.publish();
    viewer.clear();
    const read: Read = query => viewer.cache().read(query, async sent => {
      const reply = await viewer.raw(sent);
      if (reply.ownerRangePages) {
        const patch = reply.ownerRangePages[1]!.ownerPagePatch!;
        const ref = patch.rangeRows![0]!;
        expect(ref.slice(0, 2)).toEqual([1, 2]);
        if (fault === "wrong slot") ref[1] = 1;
        if (fault === "wrong base") ref[0] = 0;
        if (fault === "outside range") ref[0] = 4;
        if (fault === "wrong order key") patch.orderKeys![0] = "forged";
        if (fault === "extra reference") patch.rangeRows![1] = ref;
        if (fault === "stale patch") patch.token = patch.base!;
      }
      return reply;
    }, true, true);
    const pages = await walk(read, 12, 3);
    expect(contents(pages)).toEqual(contents(await o.fresh(12, 3)));
    // Keep the valid prefix. Read the bad page and its successor from the owner.
    expect(viewer.sent.map(sent => sent.cursor)).toEqual([undefined, pages[1]!.nextCursor, pages[2]!.nextCursor]);
  },
);

it("repairs a head with a stale forward reference and discards its batch", async () => {
  const o = owner(12);
  const viewer = o.connect();
  await walk(viewer.read, 12, 3);
  // The owner still recognizes a previous token, but the viewer has replaced
  // its copy. Echoing that token must never substitute the viewer's newer row.
  const oldBase = viewer.results[1]!.ownerPagePatch!.token;
  const original = o.threads[3]!;
  o.rename(3, "only in the newer base");
  await walk(viewer.read, 12, 3);
  o.threads[3] = original;
  o.threads.splice(1, 1);
  o.publish();
  viewer.clear();
  const read: Read = query => viewer.cache().read(query, async sent => {
    if (sent.ownerRange) sent.ownerRange[0]!.base = oldBase;
    const reply = await viewer.raw(sent);
    if (reply.ownerRangePages) {
      const ref = reply.ownerPagePatch!.rangeRows![2]!;
      expect(ref.slice(0, 2)).toEqual([1, 0]);
    }
    return reply;
  }, true, true);
  const pages = await walk(read, 12, 3);
  expect(contents(pages)).toEqual(contents(await o.fresh(12, 3)));
  expect(viewer.sent[1]!.ownerPageBase).toBe("");
  expect(viewer.sent.slice(1).every(sent => !sent.ownerRange && !sent.reuseRangeRows)).toBe(true);
  expect(viewer.traffic.rpcs).toBe(5);
});

it("interleaves changed payloads with references from both sides of a page", async () => {
  const o = owner(12);
  const viewer = o.connect();
  await walk(viewer.read, 12, 4);
  // Move two rows into the middle page by moving their neighbours out.
  o.threads[4] = { ...o.threads[4]!, updatedAt: 1_000 };
  o.threads[7] = { ...o.threads[7]!, updatedAt: 0 };
  o.rename(5, "edited between references");
  viewer.clear();
  const pages = await walk(viewer.read, 12, 4);
  expect(contents(pages)).toEqual(contents(await o.fresh(12, 4)));
  const middle = viewer.results[0]!.ownerRangePages![0]!;
  expect(Object.keys(middle.ownerPagePatch!.rangeRows!)).toEqual(["0", "3"]);
  expect(middle.entries.map(entry => entry.row.id)).toEqual(["5"]);
  expect([viewer.traffic.rpcs, viewer.traffic.rows]).toEqual([1, 3]);
});

it.each(["without opt-in", "with an unknown source base", "with one-row pages"])(
  "sends only owner-confirmed range references %s", async mode => {
    const o = owner(4);
    const viewer = o.connect();
    await walk(viewer.read, 4, 1);
    o.threads.push({ ...o.threads[0]!, id: "new", updatedAt: 1_000 });
    o.publish();
    viewer.clear();
    const read: Read = query => viewer.cache().read(query, async sent => {
      if (mode === "without opt-in") delete sent.reuseRangeRows;
      if (mode === "with an unknown source base" && sent.ownerRange) sent.ownerRange[0]!.base = "unknown";
      return viewer.raw(sent);
    }, true, true);
    const pages = await walk(read, 4, 1);
    expect(contents(pages)).toEqual(contents(await o.fresh(4, 1)));
    // An unknown base forces both that page and its dependent to send their payloads.
    const expected = mode === "without opt-in" ? 4 : mode === "with an unknown source base" ? 3 : 1;
    expect([viewer.traffic.rpcs, viewer.traffic.rows]).toEqual([1, expected]);
  },
);

it("reads the owner for a full batched page that claims another offset", async () => {
  const o = owner(400);
  const viewer = o.connect();
  await walk(viewer.read, 400);
  // No owner bases: every batched page is a full page with no patch base to check.
  viewer.reconnect();
  o.rename(320, "misplaced");
  viewer.clear();
  const read: Read = (query) => viewer.cache().read(query, async (sent) => {
    const reply = await viewer.raw(sent);
    const pages = reply.ownerRangePages;
    return pages ? { ...reply, ownerRangePages: [pages[0]!, { ...pages[1]!, rangeStart: pages[1]!.rangeStart! + 1 }, ...pages.slice(2)] } : reply;
  }, true, true);
  const pages = await walk(read, 400);
  expect(contents(pages)).toEqual(contents(await o.fresh(400)));
  expect(viewer.results[0]!.ownerRangePages).toHaveLength(7);
  expect(viewer.traffic.rpcs).toBe(7);
});

it("never serves a batched page once the viewer loses the owner's grant", async () => {
  const o = owner(200);
  const viewer = o.connect();
  await walk(viewer.read, 200);
  o.rename(150, "after the grant");
  viewer.clear();
  // The head reply carries the whole range. Then the owner revokes and the capability disappears.
  const head = await viewer.read(request(50));
  expect(viewer.results[0]!.ownerRangePages).toHaveLength(3);
  viewer.flags.range = false;
  o.state.permitted = false;
  await expect(viewer.read(request(50, head.nextCursor))).rejects.toThrow(/permission withdrawn/);
  expect(viewer.traffic.rpcs).toBe(2);
  // A restored grant still reads the owner, not the expired batch.
  o.state.permitted = true;
  viewer.flags.range = true;
  const pages = await walk(viewer.read, 200);
  expect(contents(pages)).toEqual(contents(await o.fresh(200)));
});

it.each([
  ["late", 5_001],
  ["after the clock moves back", -60_000],
] as const)("expires batched pages and reads the owner for a cursor the renderer follows %s", async (_case, jump) => {
  const clock = createSimulatedClock();
  try {
    const o = owner(150);
    const viewer = o.connect();
    await walk(viewer.read, 150);
    o.rename(120, "late");
    viewer.clear();
    const head = await viewer.read(request(50));
    expect(viewer.results[0]!.ownerRangePages).toHaveLength(2);
    clock.jump(jump);
    const next = await viewer.read(request(50, head.nextCursor));
    expect(viewer.traffic.rpcs).toBe(2);
    expect(next.rangeStart).toBe(50);
  } finally {
    clock.restore();
  }
});

type Viewer = ReturnType<ReturnType<typeof owner>["connect"]>;

it.each([
  ["a later head read", (viewer: Viewer) => viewer.read(request(50))],
  // A withdrawn grant fails the next read, wherever it goes.
  ["a failed read", (viewer: Viewer) => viewer.cache().read(request(25), async () => { throw new Error("lost"); }, true, true)
    .catch(() => undefined)],
] as const)("retires batched pages after %s", async (_case, interpose) => {
  const o = owner(200);
  const viewer = o.connect();
  await walk(viewer.read, 200);
  o.rename(150, "batched");
  viewer.clear();
  const head = await viewer.read(request(50));
  expect(viewer.results[0]!.ownerRangePages).toHaveLength(3);
  await interpose(viewer);
  viewer.clear();
  const pages = [head];
  while (pages.at(-1)!.nextCursor) pages.push(await viewer.read(request(50, pages.at(-1)!.nextCursor)));
  expect(contents(pages)).toEqual(contents(await o.fresh(200)));
  expect(viewer.traffic.rpcs).toBe(3);
});

it("stops offering a range once a refresh reads only the head page", async () => {
  const o = owner(400);
  const viewer = o.connect();
  await walk(viewer.read, 400);
  o.rename(320, "collapsed");
  viewer.clear();
  // The window keeps only its first page. Its first refresh still offers the last walk.
  await viewer.read(request(50));
  expect(viewer.sent[0]!.ownerRange).toHaveLength(7);
  o.rename(321, "still collapsed");
  viewer.clear();
  await viewer.read(request(50));
  expect(viewer.sent[0]!.ownerRange).toBeUndefined();
  expect(viewer.results[0]!.ownerRangePages).toBeUndefined();
  // Expanding again walks page by page once. The next edit is one reply again.
  viewer.clear();
  expect(contents(await walk(viewer.read, 400))).toEqual(contents(await o.fresh(400)));
  expect(viewer.traffic.rpcs).toBe(8);
  o.rename(322, "expanded");
  viewer.clear();
  await walk(viewer.read, 400);
  expect(viewer.traffic.rpcs).toBe(1);
});

it("drops a walk's chain when an earlier step was evicted, never pairing a base with another page", async () => {
  const o = owner(400);
  const viewer = o.connect();
  await walk(viewer.read, 400);
  o.rename(320, "evicted chain");
  viewer.clear();
  const ranges = (viewer.cache() as unknown as { ranges: NavigationBaselineCache<unknown> }).ranges;
  const pages = [await viewer.read(request(50))];
  for (let depth = 0; pages.at(-1)!.nextCursor; depth++) {
    // Other walks evict this one's chain while the renderer follows its fourth cursor.
    if (depth === 3) ranges.delete(ownerPageKey(target.instanceId, request(50)));
    pages.push(await viewer.read(request(50, pages.at(-1)!.nextCursor)));
  }
  expect(contents(pages)).toEqual(contents(await o.fresh(400)));
  o.rename(321, "after eviction");
  viewer.clear();
  await walk(viewer.read, 400);
  expect(viewer.sent[0]!.ownerRange).toBeUndefined();
  o.rename(322, "rebuilt");
  viewer.clear();
  await walk(viewer.read, 400);
  expect(viewer.traffic.rpcs).toBe(1);
});

it.each(["prepend", "remove"])("budgets the compact reply when a full page shifts (%s)", async direction => {
  // Four displaced pages exceed the wire cap before cross-page reuse.
  const size = 24;
  const depth = 4 * size;
  const o = owner(depth + size, 2800);
  const viewer = o.connect();
  await walk(viewer.read, depth, size);
  if (direction === "prepend") {
    for (let i = 0; i < size; i++) o.threads.push({ ...o.threads[i]!, id: `new-${i}`, updatedAt: 10_000 + i });
  } else {
    o.threads.splice(0, size);
  }
  o.publish();
  viewer.clear();
  const pages = await walk(viewer.read, depth, size);
  expect(contents(pages)).toEqual(contents(await o.fresh(depth, size)));
  for (const reply of viewer.results) expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(NAVIGATION_QUERY_MAX_RESULT_BYTES);
  expect([viewer.traffic.rpcs, viewer.traffic.rows]).toEqual([1, size]);
});

it.each(["head", "continuation"])("keeps the latest walk's range after an older %s arrives late", async kind => {
  const o = owner(12);
  const viewer = o.connect();
  await walk(viewer.read, 12, 3);
  // Hold one old reply while a new walk visits all four pages.
  const scheduler = fc.schedulerFor([1]);
  const old = kind === "head" ? request(3)
    : request(3, (await viewer.cache().read(request(3), viewer.raw, true, false)).nextCursor);
  const delayed = viewer.cache().read(old, sent => scheduler.schedule(viewer.raw(sent), "late reply"), true, true);
  expect(scheduler.count()).toBe(1);
  o.threads[10] = { ...o.threads[10]!, updatedAt: 1_000 };
  o.publish();
  await walk(viewer.read, 12, 3);
  await scheduler.waitOne();
  await delayed;
  viewer.clear();
  const pages = await walk(viewer.read, 12, 3);
  expect(contents(pages)).toEqual(contents(await o.fresh(12, 3)));
  expect([viewer.traffic.rpcs, viewer.traffic.rows]).toEqual([1, 0]);
});

it("reprices rows displaced by two pages before rejecting a later source", async () => {
  const size = 24;
  const depth = 6 * size;
  const o = owner(depth + 2 * size, 3900);
  const viewer = o.connect();
  await walk(viewer.read, depth, size);
  // Each new source can shrink the page two positions before it. The last
  // two pages really are new, and both must fit alongside those references.
  o.threads.splice(0, 2 * size);
  o.publish();
  viewer.clear();
  const pages = await walk(viewer.read, depth, size);
  expect(contents(pages)).toEqual(contents(await o.fresh(depth, size)));
  expect([viewer.traffic.rpcs, viewer.traffic.rows]).toEqual([1, 2 * size]);
  expect(viewer.traffic.bytes).toBeLessThanOrEqual(NAVIGATION_QUERY_MAX_RESULT_BYTES);
});

it("keeps the newer walk's cursor when an untracked continuation arrives late", async () => {
  const o = owner(12);
  const viewer = o.connect();
  await walk(viewer.read, 12, 3);
  o.rename(11, "a new generation");
  const scheduler = fc.schedulerFor([1, 2, 3]);
  const read: Read = query => viewer.cache().read(query,
    sent => scheduler.schedule(viewer.raw(sent), sent.cursor ? "continuation" : "head"), true, true);
  const older = read(request(3));
  const newer = read(request(3));
  await scheduler.waitOne();
  // The superseded head has no cursor mapping. Its continuation starts
  // before the current head establishes one, but finishes after page two.
  const untracked = read(request(3, (await older).nextCursor));
  await scheduler.waitOne();
  const pages = [await newer];
  pages.push(await viewer.read(request(3, pages[0]!.nextCursor)));
  await scheduler.waitOne();
  expect((await untracked).nextCursor).toBe(pages[1]!.nextCursor);
  while (pages.at(-1)!.nextCursor) pages.push(await viewer.read(request(3, pages.at(-1)!.nextCursor)));
  expect(contents(pages)).toEqual(contents(await o.fresh(12, 3)));
  viewer.clear();
  expect(contents(await walk(viewer.read, 12, 3))).toEqual(contents(await o.fresh(12, 3)));
  expect([viewer.traffic.rpcs, viewer.traffic.rows]).toEqual([1, 0]);
});

it("keeps the rest of a completed walk when another reader repeats its first cursor", async () => {
  const o = owner(6);
  const viewer = o.connect();
  const pages = await walk(viewer.read, 6, 2);
  await viewer.read(request(2, pages[0]!.nextCursor));
  o.rename(5, "changed on the last page");
  viewer.clear();
  expect(contents(await walk(viewer.read, 6, 2))).toEqual(contents(await o.fresh(6, 2)));
  expect([viewer.traffic.rpcs, viewer.traffic.rows]).toEqual([1, 1]);
});

it("drops tentative references when their source page exceeds the reply budget", async () => {
  const o = owner(73, 3800);
  const viewer = o.connect();
  await walk(viewer.read, 72, 24);
  // One unchanged row crosses from the third page into the second. Even
  // reusing that row, the third page would push the reply past 252 KiB.
  o.threads.shift();
  for (const row of o.threads) {
    if (row.id !== "48") row.title += " changed";
  }
  o.publish();
  viewer.clear();
  const pages = await walk(viewer.read, 72, 24);
  expect(contents(pages)).toEqual(contents(await o.fresh(72, 24)));
  expect(viewer.results[0]!.ownerRangePages).toHaveLength(1);
  expect(viewer.results[0]!.ownerRangePages![0]!.ownerPagePatch?.rangeRows).toBeUndefined();
  expect([viewer.traffic.rpcs, viewer.traffic.rows]).toEqual([2, 72]);
});

it("spends at most half the remaining deadline on range pages and leaves the rest to the viewer", async () => {
  const clock = createSimulatedClock();
  try {
    const o = owner(400);
    const viewer = o.connect();
    await walk(viewer.read, 400);
    o.rename(390, "near the deadline");
    viewer.clear();
    o.hooks.ownerRead = () => { clock.advance(1_000); };
    const head = await viewer.cache().read(request(50), (sent) => viewer.raw(sent, { deadlineAt: clock.now() + 8_000 }), true, true);
    const batched = viewer.results[0]!.ownerRangePages ?? [];
    expect(batched.length).toBeGreaterThan(0);
    expect(batched.length).toBeLessThan(7);
    o.hooks.ownerRead = undefined;
    let page = head;
    const pages = [head];
    while (page.nextCursor) pages.push(page = await viewer.read(request(50, page.nextCursor)));
    expect(contents(pages)).toEqual(contents(await o.fresh(400)));
    expect(viewer.traffic.rpcs).toBe(8 - batched.length);
  } finally {
    clock.restore();
  }
});

it("stops a range reply at the result budget after the owner loses its bases", async () => {
  const o = owner(400, 900);
  const viewer = o.connect();
  await walk(viewer.read, 400);
  viewer.reconnect();
  o.rename(10, "rebaselined");
  viewer.clear();
  const pages = await walk(viewer.read, 400);
  expect(contents(pages)).toEqual(contents(await o.fresh(400)));
  for (const reply of viewer.results) expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(NAVIGATION_QUERY_MAX_RESULT_BYTES);
  expect(viewer.results[0]!.ownerRangePages?.length ?? 0).toBeLessThan(7);
  expect(viewer.traffic.rpcs).toBeGreaterThan(1);
  expect(viewer.traffic.rpcs).toBeLessThan(8);
  // Every page is a full rebaseline here. The next edit is one compact reply again.
  viewer.clear();
  o.rename(11, "compact again");
  await walk(viewer.read, 400);
  expect([viewer.traffic.rpcs, viewer.traffic.rows]).toEqual([1, 1]);
});

it("reads page by page when the viewer has evicted the bases a range would need", async () => {
  const o = owner(400);
  // Four retained pages: the cold walk's last four, without the head or its first continuations.
  const viewer = o.connect("viewer", { maxEntries: 4 });
  await walk(viewer.read, 400);
  o.rename(5, "evicted head");
  viewer.clear();
  const pages = await walk(viewer.read, 400);
  expect(contents(pages)).toEqual(contents(await o.fresh(400)));
  expect(viewer.sent.every(sent => !sent.ownerRange)).toBe(true);
  expect(viewer.traffic.rpcs).toBe(8);
});

it("keeps a peer without the capability on page-by-page revalidation", async () => {
  const o = owner(200);
  const legacyOwner = o.connect("legacy-owner", { ownerRange: false });
  await walk(legacyOwner.read, 200);
  o.rename(150, "old owner");
  legacyOwner.clear();
  const pages = await walk(legacyOwner.read, 200);
  expect(contents(pages)).toEqual(contents(await o.fresh(200)));
  // The viewer offered a range; an owner without the grant answers only the head.
  expect(legacyOwner.sent[0]!.ownerRange).toHaveLength(3);
  expect(legacyOwner.results.every(reply => !reply.ownerRangePages)).toBe(true);
  expect([legacyOwner.traffic.rpcs, legacyOwner.traffic.rows]).toEqual([4, 1]);
  const legacyViewer = o.connect("legacy-viewer", { viewerRange: false });
  await walk(legacyViewer.read, 200);
  legacyViewer.clear();
  await walk(legacyViewer.read, 200);
  expect(legacyViewer.sent.every(sent => !sent.ownerRange)).toBe(true);
  expect(legacyViewer.traffic.rpcs).toBe(4);
});

it("rejects a forged range base and a cursor-shaped base without trusting either", async () => {
  const o = owner(200);
  const viewer = o.connect();
  const cold = await walk(viewer.read, 200);
  viewer.clear();
  const forged = await viewer.raw({ ...request(50), ownerPageBase: "", ownerRange: [
    { pageSize: 50, base: "not-a-token" }, { pageSize: 50, base: cold[1]!.nextCursor!.slice(0, 128) },
    { pageSize: 100, base: "" },
  ] });
  // Unknown bases get full owner pages from the owner's own walk.
  expect(forged.ownerRangePages!.map(page => [page.rangeStart, page.entries.length, page.ownerPagePatch?.base])).toEqual([
    [50, 50, undefined], [100, 50, undefined], [150, 50, undefined],
  ]);
  for (const malformed of [[], Array(17).fill({ pageSize: 50, base: "" }), [{ pageSize: 0, base: "" }],
    [{ pageSize: 50, base: "x".repeat(129) }], [{ pageSize: 50, base: "", reuseOwnerMetadata: false }]]) {
    const reply = await viewer.raw({ ...request(50), ownerPageBase: "", ownerRange: malformed as never });
    expect(reply.ownerRangePages).toBeUndefined();
  }
  // A cursor read never carries a range, even when asked.
  const continuation = await viewer.raw({ ...request(50, cold[0]!.nextCursor), ownerPageBase: "",
    ownerRange: [{ pageSize: 50, base: "" }] });
  expect(continuation.ownerRangePages).toBeUndefined();
});

it("serves each completed walk from one owner generation through interleaved edits, overlap and lost replies", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.constantFrom("edit", "lose", "overlap", "reconnect"), { minLength: 1, maxLength: 4 }),
    async (scheduler, plan) => {
      const o = owner(200);
      const viewer = o.connect();
      await walk(viewer.read, 200);
      const versions: string[] = [];
      const snapshot = () => JSON.stringify(o.threads.map(row => [row.id, row.title]));
      let lose = false;
      const read: Read = (query) => viewer.cache().read(query, async (sent) => {
        await scheduler.schedule(Promise.resolve(), sent.cursor ? "continuation" : "head");
        const reply = await viewer.raw(sent);
        await scheduler.schedule(Promise.resolve(), "reply");
        if (lose) {
          lose = false;
          throw new Error("lost");
        }
        return reply;
      }, true, viewer.flags.range);
      for (const [step, action] of plan.entries()) {
        versions.length = 0;
        versions.push(snapshot());
        if (action === "lose") lose = true;
        if (action === "reconnect") viewer.reconnect();
        const walks = [walk(read, 200).catch((error: Error) => {
          if (error.message !== "lost") throw error;
          return undefined;
        })];
        if (action === "overlap") walks.push(walk(read, 200));
        const edit = scheduler.schedule(Promise.resolve(), "owner edit").then(() => {
          // Alternate promotions and title edits. Keep the oracle in descending time order.
          if (step % 2 === 0) {
            o.threads.unshift({ ...o.threads.pop()!, updatedAt: 1_000 + step });
            o.publish();
          } else {
            o.rename((step * 37) % 200, `edit ${step}`);
          }
          versions.push(snapshot());
        });
        let done = false;
        const settled = Promise.all([...walks, edit]).finally(() => { done = true; });
        await drainSchedulerUntil(scheduler, () => done);
        const finished = (await settled).slice(0, walks.length) as Array<NavigationQueryPage[] | undefined>;
        for (const pages of finished) {
          if (!pages) continue;
          // Never a mix: every row comes from the generation its head page started.
          expect(new Set(pages.map(page => page.generation)).size).toBe(1);
          const seen = JSON.stringify(pages.flatMap(page => page.entries.map(entry => [entry.row.id, entry.row.title])));
          expect(versions).toContain(seen);
        }
      }
      // Quiescent convergence in at most two owner replies.
      viewer.clear();
      const pages = await walk(viewer.read, 200);
      expect(contents(pages)).toEqual(contents(await o.fresh(200)));
      expect(viewer.traffic.rpcs).toBeLessThanOrEqual(2);
    }), { numRuns: dstRunCount(4) });
});

function pinnedGroup(size: number) {
  const o = owner(size);
  for (let i = 1; i < size; i++) o.threads[i] = { ...o.threads[i]!, parentThreadId: "0", parentThreadBackend: "codex" };
  o.publish();
  return o;
}

it("retains all 64 sidebar pages alongside the independent pin snapshot", async () => {
  const o = owner(32);
  const viewer = o.connect();
  const state: PinnedNavigationReadState = new Map();
  const views = Array.from({ length: 4 }, (_, i): Read => query =>
    viewer.read({ ...query, attentionView: { id: `window-${i}`, promoteOnTurnEnd: true } }));
  for (const title of ["original", "edited", "edited again"]) {
    o.rename(0, title);
    viewer.clear();
    for (const read of views) {
      const pages = await walk(read, 32, 2);
      expect(pages.flatMap(page => page.entries.map(entry => entry.row.title))).toEqual(o.threads.map(row => row.title));
    }
    if (title !== "original") expect([viewer.traffic.rpcs, viewer.traffic.rows]).toEqual([4, 4]);
    const pins = await readFederationPinnedSnapshot({ getNavigationQueryPage: viewer.raw }, ["codex:0"], {}, state, true, true);
    expect(pins.threads[0]!.title).toBe(title);
  }
});

it.each([false, true])("revalidates a 304-row pinned group after one edit (range %s)", async (range) => {
  const o = pinnedGroup(304);
  const viewer = o.connect();
  const backend = { getNavigationQueryPage: viewer.raw };
  const state: PinnedNavigationReadState = new Map();
  const read = () => readFederationPinnedSnapshot(backend, ["codex:0"], {}, state, true, range);
  const first = await read();
  expect(first.threads).toHaveLength(304);
  o.rename(250, "pinned edit");
  viewer.clear();
  const next = await read();
  expect(next.threads.find(row => row.id === "250")?.title).toBe("pinned edit");
  expect(next.threads.map(row => row.id)).toEqual(first.threads.map(row => row.id));
  expect([viewer.traffic.rpcs, viewer.traffic.rows]).toEqual([range ? 1 : 4, 1]);
  // An unchanged group still costs one revision acknowledgment.
  viewer.clear();
  expect((await read()).threads).toEqual(next.threads);
  expect(viewer.traffic.rpcs).toBe(1);
  expect(viewer.results[0]!.unchanged).toBe(true);
});

it("restores a pinned group after a removal from its held continuation", async () => {
  const o = pinnedGroup(104);
  const viewer = o.connect();
  const state: PinnedNavigationReadState = new Map();
  const read = () => readFederationPinnedSnapshot({ getNavigationQueryPage: viewer.raw }, ["codex:0"], {}, state, true, true);
  const first = await read();
  const removed = first.threads[10]!.id;
  o.threads.splice(o.threads.findIndex(row => row.id === removed), 1);
  o.publish();
  viewer.clear();
  const next = await read();
  const fresh = await readFederationPinnedSnapshot({ getNavigationQueryPage: o.connect("oracle").raw }, ["codex:0"]);
  expect(next.threads).toEqual(fresh.threads);
  // The parent's child count changed. The child crossing the boundary did not.
  expect([viewer.traffic.rpcs, viewer.traffic.rows]).toEqual([1, 1]);
});

it("discards a pinned range batch when its head page needs a repair", async () => {
  const o = pinnedGroup(204);
  const viewer = o.connect();
  const state: PinnedNavigationReadState = new Map();
  let corrupt = false;
  const backend = { getNavigationQueryPage: async (sent: FederationNavigationPageRequest) => {
    const wire = await viewer.raw(sent);
    if (!corrupt || sent.cursor || !wire.ownerPagePatch) return wire;
    corrupt = false;
    return { ...wire, ownerPagePatch: { ...wire.ownerPagePatch, slots: { 0: 1000 } } };
  } };
  const read = () => readFederationPinnedSnapshot(backend, ["codex:0"], {}, state, true, true);
  await read();
  o.rename(150, "repaired");
  corrupt = true;
  viewer.clear();
  const next = await read();
  expect(next.threads.find(row => row.id === "150")?.title).toBe("repaired");
  // Batched head, its fresh repair, then each continuation of the new generation.
  expect(viewer.traffic.rpcs).toBe(4);
  expect(viewer.sent[1]!.ownerRange).toBeUndefined();
});

it("reads the owner for a batched pinned page that does not continue the group", async () => {
  const o = pinnedGroup(304);
  const viewer = o.connect();
  const state: PinnedNavigationReadState = new Map();
  let shift = false;
  const backend = { getNavigationQueryPage: async (sent: FederationNavigationPageRequest) => {
    const wire = await viewer.raw(sent);
    if (!shift || !wire.ownerRangePages) return wire;
    shift = false;
    return { ...wire, ownerRangePages: wire.ownerRangePages.map(page => ({ ...page, rangeStart: page.rangeStart! + 1 })) };
  } };
  const read = () => readFederationPinnedSnapshot(backend, ["codex:0"], {}, state, true, true);
  const first = await read();
  // Full pages after the owner loses its bases, so no patch base can catch the offset.
  viewer.reconnect();
  o.rename(250, "shifted");
  shift = true;
  viewer.clear();
  const next = await read();
  expect(next.threads.map(row => row.id)).toEqual(first.threads.map(row => row.id));
  expect(next.threads.find(row => row.id === "250")?.title).toBe("shifted");
  expect(viewer.traffic.rpcs).toBe(4);
});
