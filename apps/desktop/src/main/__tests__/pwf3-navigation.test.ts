import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import fc from "fast-check";
import { expect, it } from "vitest";
import { encodeCbor, revision } from "@pwragent/federation/pwf3/cbor";
import { Session, type Options } from "@pwragent/federation/pwf3-transport/session";
import { PeerDirectoryPublisher } from "@pwragent/federation/pwf3-navigation/directory";
import { Pwf3CollectionId as Id, WireErrorCode as E, type CollectionRead, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { compactNavigationDirectoryGitStatus, type NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { LiveCollections } from "../app-server/pwf3-live-collections";
import { createCollectionService, MAX_RETAINED_PWF3_PROJECTION_BYTES, projectCollection } from "../app-server/pwf3-collection-service";
import { NavigationQueryPool } from "../app-server/navigation-query-pool";
import { NavigationQueryError } from "../app-server/navigation-query-store";
import { Pwf3NavigationBridge } from "../federation/pwf3-navigation-bridge";

function identity(id: string) {
  const { privateKey } = generateKeyPairSync("ed25519");
  const key = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32);
  return { id, key, scopes: 8191n, sign: (data: Uint8Array) => sign(null, data, privateKey) };
}

async function pair(publisher?: PeerDirectoryPublisher, scopes = 8191n, owner = new LiveCollections(), features = 15n,
  admission = new NavigationQueryPool()) {
  const host = identity("host");
  const viewer = identity("viewer");
  const service = createCollectionService();
  let pages = 0;
  const pool = { readPwf3: admission.readPwf3.bind(admission), readCollection(request: CollectionRead, sources: LiveCollections["sources"], peer?: string,
    page?: (bytes: Uint8Array) => void) {
    return service.read("federation:" + peer, request, sources, bytes => {
      pages++;
      page?.(bytes);
    }, peer !== undefined);
  } };
  function port(target: () => Session) {
    return { pause() {}, resume() {}, close() {}, write(bytes: Buffer, done: () => void) {
      queueMicrotask(() => {
        target().receive(bytes);
        done();
      });
    } };
  }
  const ready = Promise.withResolvers<void>();
  let id = 0;
  const options: Options = {
    identity: host, pins: () => [viewer], scopes, features: features | 256n, now: () => performance.now(),
    profiles: new Map([1, 2, 3, 4, 5, 6].map(key => [key, 1])),
    async handle(frame, signal, session) {
      await (session === client ? clientBridge : serverBridge).handle(frame, signal);
    },
  };
  const server: Session = new Session(port(() => client), { ...options, ready: () => ready.resolve() });
  const client: Session = new Session(port(() => server), {
    ...options, identity: viewer, pins: () => [host],
  }, host);
  const serverBridge = new Pwf3NavigationBridge(server, pool, owner, () => ++id, publisher);
  const clientBridge = new Pwf3NavigationBridge(client, pool, new LiveCollections(), () => ++id);
  await ready.promise;
  return { owner, service, clientBridge, serverBridge, pages: () => pages,
    read: (r: CollectionRead) => clientBridge.read(r, 3000, new AbortController().signal),
    close() {
      serverBridge.dispose();
      client.close();
      server.close();
    } };
}

it("matches local owner reads after generated projection changes over encrypted sessions", async () => {
  const p = await pair();
  let seq = 0n;
  try {
    await fc.assert(fc.asyncProperty(fc.array(fc.nat(20), { maxLength: 12 }), fc.integer({ min: 1, max: 10 }),
      async (rows, limit) => {
        const id = Id.THREAD_LIST;
        p.owner.replace(id, null, rows, ++seq);
        const request: CollectionRead = { collection_id: id, scope_params: null, page_limit: limit };
        for (const mode of ["page", "revision", "range", "change"]) {
          if (mode === "change") p.owner.replace(id, null, [...rows.slice(0, -1), 99], ++seq);
          const local = p.service.read("federation:viewer", request, p.owner.sources);
          const remote = await p.read(request);
          expect(remote).toEqual(local);
          if (!local.ok) throw new Error("Expected successful read");
          request.known_rev = mode === "page" ? local.value.collection_rev : undefined;
          if (local.value.kind === "Page") request.known_baseline = local.value;
        }
      }), { numRuns: 8, examples: [[[0, 0], 2]] });
  } finally {
    p.close();
  }
});

it("pages 100 repositories × 100 branches × 20 commits with one visit per row", async () => {
  const p = await pair();
  let visits = 0;
  let count = 0;
  let pages = 0;
  async function scan(id: Id, scope: string, size: number) {
    const snapshot = projectCollection(Array.from({ length: size }, (_, index) => [scope, index]), 1n);
    p.owner.publish(id, scope, { ...snapshot, row(index) {
      visits++;
      return snapshot.row(index);
    } });
    let cursor: Uint8Array | undefined;
    do {
      const result = await p.read({ collection_id: id, scope_params: scope, page_limit: 200, cursor });
      if (!result.ok || result.value.kind !== "Page") throw new Error(result.ok ? result.value.kind : String(result.error.code));
      pages++;
      count += result.value.items.length;
      cursor = result.value.next_cursor;
    } while (cursor);
    p.owner.revoke(id, scope);
  }
  try {
    await scan(Id.WORKSPACE_DIRS, "all", 100);
    for (let i = 0; i < 100; i++) {
      await scan(Id.WORKSPACE_BRANCHES, String(i), 100);
      await scan(Id.WORKSPACE_COMMITS, String(i), 100 * 20);
    }
    expect(count).toBe(210100);
    expect(visits).toBe(count);
    expect(p.pages()).toBe(pages);
  } finally {
    p.close();
  }
});

it("broadcasts one shared payload per peer and resyncs an epoch gap", async () => {
  const publisher = new PeerDirectoryPublisher(5n);
  const p = await pair(publisher);
  const received: Uint8Array[] = [];
  try {
    for (let i = 0; i < 100; i++) publisher.subscribe(payload => received.push(payload));
    p.clientBridge.directory = { epoch: 4n, seq: 0n, peers: new Map() };
    const peer = { peerId: "one", displayName: "One", coreFeatures: 1n, domainProfiles: new Map([[1, 1]]), statusFlags: 0 };
    publisher.change(peer);
    publisher.change({ ...peer, displayName: "Two" });
    publisher.flush();
    await new Promise(resolve => setImmediate(resolve));
    expect(received.length).toBe(100);
    expect(new Set(received).size).toBe(1);
    expect(p.clientBridge.directory).toEqual(publisher.snapshot());
    publisher.change("one");
    publisher.flush();
    await new Promise(resolve => setImmediate(resolve));
    expect(p.clientBridge.directory).toEqual(publisher.snapshot());
    expect(p.pages()).toBe(1);
  } finally {
    p.close();
  }
});

it("fences a delegated thread against origin replacement and cross-peer writes", async () => {
  const p = await pair(undefined, 15n);
  try {
    const thread = p.serverBridge.spawn({ title: "new" });
    expect(thread.link_origin).toBe("viewer");
    expect(Reflect.set(thread, "link_origin", "host")).toBe(false);
    p.serverBridge.guard(thread, {});
    expect(() => p.clientBridge.guard(thread, {})).toThrowError(expect.objectContaining({ code: E.ERR_LINK_ORIGIN_FENCED }));
    expect(() => p.serverBridge.guard(thread, { link_origin: "host" })).toThrow();
  } finally {
    p.close();
  }
});

it("commits state, revision and resume sequence together and resets a stale resume", async () => {
  const p = await pair();
  const tick = () => new Promise(resolve => setImmediate(resolve));
  try {
    const request = { collection_id: Id.THREAD_LIST, scope_params: null };
    p.owner.replace(Id.THREAD_LIST, null, [], 1n);
    const gate = Promise.withResolvers<void>();
    const reasons: number[] = [];
    const slot = {
      current: { state: [1], rangeRev: new Uint8Array(32), resumeSeq: 1n },
      async apply(draft: number[]) {
        draft.push(2);
        await gate.promise;
        return { state: draft, rangeRev: new Uint8Array(32).fill(2) };
      },
      reset(reason: number) { reasons.push(reason); },
    };
    p.clientBridge.events.open(1, request, slot);
    await tick();
    p.serverBridge.events.publish(1, 2n, [2]);
    await tick();
    expect(slot.current).toEqual({ state: [1], rangeRev: new Uint8Array(32), resumeSeq: 1n });
    gate.resolve();
    await tick();
    expect(slot.current).toEqual({ state: [1, 2], rangeRev: new Uint8Array(32).fill(2), resumeSeq: 2n });
    p.clientBridge.events.close(1);
    p.clientBridge.events.open(2, request, slot);
    await tick();
    expect(reasons).toEqual([E.ERR_CURSOR_EXPIRED]);
  } finally {
    p.close();
  }
});

it("denies Git reads without Git scope and preserves numeric deadline and cancellation errors", async () => {
  const p = await pair(undefined, 1n);
  try {
    const request = { collection_id: Id.WORKSPACE_COMMITS, scope_params: null };
    expect(await p.read(request)).toMatchObject({ error: { code: E.ERR_SCOPE_DENIED } });
    expect(await p.clientBridge.read(request, 0, new AbortController().signal))
      .toMatchObject({ error: { code: E.ERR_DEADLINE_EXCEEDED } });
    const caller = new AbortController();
    const result = p.clientBridge.read({ collection_id: Id.THREAD_LIST, scope_params: null }, 1000, caller.signal);
    caller.abort();
    expect(await result).toMatchObject({ error: { code: E.ERR_CANCELLED } });
  } finally {
    p.close();
  }
});

it("reports cursor expiry if retained detail changes between backing pages", async () => {
  const index = { directories: [], threads: [{ id: "t", source: "codex" }] } as unknown as NavigationQueryIndex;
  const owner = new LiveCollections({
    index: async () => index,
    peers: () => [], todos: async () => [], dependencies: async () => [],
    async detailPage(_thread, name, cursor) {
      if (cursor) throw new NavigationQueryError("navigation_cursor_expired", "The owner detail changed");
      return { name, revision: "before", complete: false, nextCursor: "page-two", values: {} };
    },
  });
  const p = await pair(undefined, 8191n, owner);
  try {
    await expect(p.read({ collection_id: Id.THREAD_SUBAGENTS, scope_params: tuple("t", "codex"), page_limit: 1 }))
      .resolves.toMatchObject({ ok: false, error: { code: E.ERR_CURSOR_EXPIRED, retryable: true } });
  } finally { p.close(); }
});

it("evicts retained detail across viewers and thread scopes at the process backing limit", async () => {
  const threads = Array.from({ length: 12 }, (_, i) => ({ id: `t${i}`, source: "codex" }));
  const index = { directories: [], threads } as unknown as NavigationQueryIndex;
  const row = "x".repeat(200_000);
  let backingReads = 0;
  const viewer = () => new LiveCollections({
    index: async () => index,
    peers: () => [], todos: async () => [], dependencies: async () => [],
    async detailPage(_thread, name) {
      backingReads++;
      return { name, revision: "stable", complete: true,
        values: { subAgents: Array.from({ length: 5 }, (_, i) => ({
          monitorId: String(i), task: row, status: "running", createdAt: 1, updatedAt: 1,
        })) } };
    },
  });
  const request = (threadId: string): CollectionRead => ({ collection_id: Id.THREAD_SUBAGENTS,
    scope_params: tuple(threadId, "codex"), page_limit: 1 });
  const a = viewer(), b = viewer(), signal = new AbortController().signal;
  const service = createCollectionService();
  const first = request(threads[0].id);
  const sources = await a.forRead(first, signal);
  const page = service.read("peer-a", first, sources);
  if (!page.ok || page.value.kind !== "Page" || !page.value.next_cursor) throw new Error("Expected a retained first page");
  const next = { ...first, cursor: page.value.next_cursor };
  await a.forRead(next, signal);
  expect(backingReads).toBe(1);
  for (const { id } of threads.slice(1)) await a.forRead(request(id), signal);
  for (const { id } of threads) await b.forRead(request(id), signal);
  expect(backingReads).toBe(24);
  const { retainedBytes } = new NavigationQueryPool().getBudgetUsage();
  expect(retainedBytes).toBeGreaterThan(15_000_000);
  expect(retainedBytes).toBeLessThanOrEqual(MAX_RETAINED_PWF3_PROJECTION_BYTES);
  await expect(a.forRead(next, signal)).rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
  expect(backingReads).toBe(24);
});

it("admits native collection projections before loading owner data and reserves slots for exact reads", async () => {
  const threads = Array.from({ length: 8 }, (_, i) => ({ id: `t${i}`, source: "codex" }));
  const index = { directories: [], threads } as unknown as NavigationQueryIndex;
  const gate = Promise.withResolvers<void>();
  let started = 0;
  const owner = new LiveCollections({
    index: async () => { started++; await gate.promise; return index; },
    peers: () => [], todos: async () => [], dependencies: async () => [],
  });
  const pool = new NavigationQueryPool();
  const p = await pair(undefined, 8191n, owner, 15n, pool);
  try {
    const reads = threads.map(({ id }) => p.read({ collection_id: Id.THREAD_SUBAGENTS, scope_params: tuple(id, "codex") }));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(started).toBe(6);
    expect(pool.getBudgetUsage()).toMatchObject({ activeReads: 6, exactResources: 8 });
    await expect(pool.readExact({ kind: "scheduled", consumerId: "local-scheduled", identity: "local-scheduled",
      operation: "first", load: async () => ({ actions: [], complete: true }) })).resolves.toMatchObject({ actions: [] });
    pool.release("local-scheduled");
    gate.resolve();
    for (const result of await Promise.all(reads)) expect(result.ok).toBe(true);
    expect(started).toBe(8);
    expect(pool.getBudgetUsage()).toMatchObject({ activeReads: 0, exactResources: 0 });
  } finally {
    gate.resolve();
    p.close();
  }
});

it("reads every live inventory projection and rejects scopes outside the authorized index", async () => {
  let index = {
    directories: [{ key: "d", label: "repo", path: "/repo", gitStatus: {
      branches: ["main"], recentCommits: [{ sha: "12345678", shortSha: "1234", subject: "subject" }],
    } }],
    threads: [{ id: "t", title: "title", source: "codex", inbox: { inInbox: false },
      linkedDirectories: [{ id: "d", path: "/repo" }],
      queuedTurns: [{ queueEntryId: "q", origin: "manual", displayText: "hello", createdAt: 1 }],
      prs: [{ org: "example", repo: "project", number: 1 }],
      subAgents: [{ monitorId: "m", task: "work" }],
      permissionTransitionLog: [{ id: "a", status: "applied", occurredAt: 2 }],
      pendingWakes: [{ kind: "scheduled_action", actionId: "s" }],
    }],
  } as unknown as NavigationQueryIndex;
  const owner = new LiveCollections({
    index: async () => index,
    peers: () => [{ peerId: "p", displayName: "name", coreFeatures: 1n, domainProfiles: new Map(), statusFlags: 0 }],
    todos: async () => [{ id: "todo", title: "task", status: "open" }],
    dependencies: async () => [{ id: "dep", mode: "all", onFailure: "wait" }],
  });
  const p = await pair(undefined, 8191n, owner);
  try {
    for (const id of Object.values(Id)) {
      const scope = id === Id.THREAD_LIST || id === Id.PROJECT_DIRS || id === Id.PEER_DIRECTORY ? null
        : id === Id.WORKSPACE_BRANCHES || id === Id.WORKSPACE_COMMITS ? tuple("d") : tuple("t", "codex");
      const request = { collection_id: id, scope_params: scope };
      const sources = await owner.forRead(request, new AbortController().signal);
      const local = p.service.read("federation:viewer", request, sources);
      const result = await p.read(request);
      expect(result).toMatchObject({ ok: true, value: { kind: "Page", total_hint: 1 } });
      expect(result).toEqual(local);
    }
    index = { ...index, threads: [] };
    expect(await p.read({ collection_id: Id.THREAD_TODOS, scope_params: tuple("t", "codex") }))
      .toMatchObject({ error: { code: E.ERR_SCOPE_DENIED } });
  } finally {
    p.close();
  }
});

function directoryPeer(peerId: string) {
  return { peerId, displayName: peerId, coreFeatures: 0n, domainProfiles: new Map<number, number>(), statusFlags: 0 };
}

async function replayDirectories(commands: number[]) {
  const shared = new LiveCollections();
  const sessions: Awaited<ReturnType<typeof pair>>[] = [];
  try {
    for (const action of commands) {
      if (action === sessions.length && action < 2) {
        sessions.push(await pair(new PeerDirectoryPublisher(1n, [directoryPeer(String(action))]), 8191n, shared));
      } else if (action >= 2 && sessions[action - 2]) {
        const page = await sessions[action - 2].read({ collection_id: Id.PEER_DIRECTORY, scope_params: null });
        if (!page.ok || page.value.kind !== "Page") throw new Error("Missing peer page");
        expect(page.value.items.map(item => item instanceof Map && item.get(1))).toEqual([String(action - 2)]);
      }
    }
  } finally {
    for (const session of sessions) session.close();
  }
}

it("keeps the first directory visible after a second bridge attaches", () => replayDirectories([0, 1, 2]));

it("isolates directory reads across bridge attachment orders", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.integer({ min: 0, max: 3 }), { maxLength: 16 }),
    replayDirectories), { numRuns: 5 });
});

async function pageAll(p: Awaited<ReturnType<typeof pair>>, request: CollectionRead) {
  let cursor: Uint8Array | undefined;
  let count = 0;
  do {
    const result = await p.read({ ...request, cursor });
    if (!result.ok || result.value.kind !== "Page") throw new Error("Missing page");
    count += result.value.items.length;
    cursor = result.value.next_cursor;
  } while (cursor);
  return count;
}

it("projects each published directory once across pages and readers", async () => {
  const size = 8;
  let visits = 0;
  class CountingPublisher extends PeerDirectoryPublisher {
    override snapshot() {
      const result = super.snapshot();
      visits += result.peers.size;
      return result;
    }
  }
  const publisher = new CountingPublisher(1n, Array.from({ length: size }, (_, i) => directoryPeer(String(i))));
  const request = { collection_id: Id.PEER_DIRECTORY, scope_params: null, page_limit: 4 };
  const first = await pair(publisher);
  const second = await pair(publisher);
  try {
    expect(await pageAll(first, request)).toBe(size);
    expect(await pageAll(second, request)).toBe(size);
    expect(visits).toBe(size);
    publisher.change(directoryPeer("added"));
    publisher.flush();
    expect(await pageAll(first, request)).toBe(size + 1);
    expect(visits).toBe(2 * size + 1);
  } finally {
    first.close();
    second.close();
  }
});

it("projects live commits once across cursor pages and refreshes on replacement", async () => {
  const size = 8;
  let visits = 0;
  const inventory = (version: string) => ({
    threads: [], directories: [{ key: "d", gitStatus: {
      recentCommits: Array.from({ length: size }, (_, i) => ({
        sha: String(i), shortSha: String(i), get subject() { visits++; return version; },
      })),
    } }],
  }) as unknown as NavigationQueryIndex;
  let index = inventory("one");
  const owner = new LiveCollections({ index: async () => index, peers: () => [], todos: async () => [], dependencies: async () => [] });
  const p = await pair(undefined, 8191n, owner);
  const request = { collection_id: Id.WORKSPACE_COMMITS, scope_params: tuple("d"), page_limit: 4 };
  try {
    expect(await pageAll(p, request)).toBe(size);
    expect(visits).toBe(size);
    index = inventory("two");
    const result = await p.read(request);
    expect(result).toMatchObject({ ok: true, value: { items: expect.arrayContaining([tuple("0", "0", "two")]) } });
    expect(visits).toBe(2 * size);
  } finally {
    p.close();
  }
});

it.each([Id.THREAD_LIST, Id.PROJECT_DIRS])("projects inventory %i once per immutable observation", async id => {
  const size = 8;
  let visits = 0;
  const keys = Array.from({ length: size }, (_, i) => String(i));
  const index = {
    threads: keys.map(key => ({ id: key, source: "codex", inbox: { inInbox: false }, linkedDirectories: [],
      get title() { visits++; return key; } })),
    directories: keys.map(key => ({ key, get label() { visits++; return key; } })),
  } as unknown as NavigationQueryIndex;
  const owner = new LiveCollections({ index: async () => index, peers: () => [], todos: async () => [], dependencies: async () => [] });
  const p = await pair(undefined, 8191n, owner);
  try {
    expect(await pageAll(p, { collection_id: id, scope_params: null, page_limit: 4 })).toBe(size);
    expect(visits).toBe(size);
  } finally {
    p.close();
  }
});

it("binds the exact ACP backend into the desktop thread revision", async () => {
  const index = { directories: [], threads: ["acp:antigravity", "acp:other"].map(source => ({
    id: source, source, title: "title", inbox: { inInbox: false }, linkedDirectories: [],
  })) } as unknown as NavigationQueryIndex;
  const p = await pair(undefined, 8191n, new LiveCollections({
    index: async () => index, peers: () => [], todos: async () => [], dependencies: async () => [],
  }));
  try {
    const result = await p.read({ collection_id: Id.THREAD_LIST, scope_params: null });
    if (!result.ok || result.value.kind !== "Page") throw new Error("Missing threads");
    expect(result.value.items).toHaveLength(2);
    for (const row of result.value.items) {
      if (!(row instanceof Map)) throw new Error("Missing row");
      expect(row.get(6)).toBe(3);
      expect(row.get(17)).toBe(row.get(1));
      const content = new Map(row);
      content.delete(16);
      expect(Buffer.from(row.get(16) as Uint8Array)).toEqual(revision(encodeCbor(content)).subarray(0, 16));
    }
  } finally {
    p.close();
  }
});

it.each([7, 9])("projects owner thread field %i independently of inventory position", async field => {
  const index = { directories: [], threads: [{ id: "t", title: "title", source: "codex", inbox: { inInbox: true },
    primaryGitRepository: "github.com/org/repo", linkedDirectories: [{ id: "worktree" }] }] } as unknown as NavigationQueryIndex;
  const inventory = {
    index: async () => index, peers: () => [], todos: async () => [], dependencies: async () => [],
    attentionOrder: () => ({ nextRank: 43, members: new Map([
      [JSON.stringify([null, "codex", "t"]), { rank: 42, active: false, updatedAt: 1 }],
    ]) }),
  };
  const p = await pair(undefined, 8191n, new LiveCollections(inventory));
  try {
    const result = await p.read({ collection_id: Id.THREAD_LIST, scope_params: null });
    if (!result.ok || result.value.kind !== "Page") throw new Error("Missing threads");
    const row = result.value.items[0];
    expect(row instanceof Map && row.get(field)).toBe(field === 7 ? 42 : "github.com/org/repo");
  } finally {
    p.close();
  }
});

it.each([0, 60, 61, 62])("respects negotiated delta and envelope depth at %i", async depth => {
  const p = await pair(undefined, 8191n, new LiveCollections(), depth ? 15n : 11n);
  const request = { collection_id: Id.THREAD_QUEUE, scope_params: null };
  try {
    p.owner.replace(Id.THREAD_QUEUE, null, ["keep", "old"], 1n);
    const first = await p.read(request);
    if (!first.ok || first.value.kind !== "Page") throw new Error("Missing baseline");
    let item: DetCbor = "new";
    for (let i = 0; i < depth; i++) item = [item];
    if (depth) p.owner.replace(Id.THREAD_QUEUE, null, ["keep", item], 2n);
    const result = await p.read({ ...request, known_baseline: depth === 62 ? undefined : first.value });
    if (depth === 62) {
      expect(result).toMatchObject({ ok: true, value: { kind: "Page", items: ["keep"] } });
      if (result.ok && result.value.kind === "Page") {
        expect(await p.read({ ...request, cursor: result.value.next_cursor })).toMatchObject({ error: { code: E.ERR_ITEM_TOO_LARGE } });
      }
    } else {
      expect(result).toMatchObject({ ok: true, value: { kind: depth === 60 ? "Delta" : "Page" } });
    }
    expect(await p.read({ ...request, page_limit: 1 })).toMatchObject({ ok: true });
  } finally {
    p.close();
  }
});

it.each([Id.THREAD_TODOS, Id.THREAD_DEPENDENCIES, Id.THREAD_QUEUE])("visits scoped rows once per sweep for %i", async id => {
  let visits = 0;
  let loads = 0;
  const rows = Array.from({ length: 12 }, (_, i) => ({
    get id() { visits++; return String(i); }, get queueEntryId() { visits++; return String(i); },
    mode: "all" as const, onFailure: "wait" as const, status: "open" as const, title: "todo",
  }));
  const index = { directories: [], threads: [{ id: "t", source: "codex", queuedTurns: rows }] } as unknown as NavigationQueryIndex;
  const load = async () => { loads++; return rows; };
  const owner = new LiveCollections({ index: async () => index, peers: () => [], todos: load, dependencies: load });
  const p = await pair(undefined, 8191n, owner);
  try {
    const request = { collection_id: id, scope_params: tuple("t", "codex"), page_limit: 3 };
    expect(await pageAll(p, request)).toBe(12);
    expect(visits).toBe(12);
    expect(loads).toBe(id === Id.THREAD_QUEUE ? 0 : 1);
    if (id !== Id.THREAD_QUEUE) {
      rows.pop();
      expect(await pageAll(p, request)).toBe(11);
    }
  } finally {
    p.close();
  }
});

it("pages, anchors and refreshes equal thread IDs by backend over collection RPC", async () => {
  const inventory = (title: string) => ({
    directories: [],
    threads: ["codex", "claude"].map(source => ({
      source, id: "same:id", title: source === "codex" ? "fixed" : title,
      inbox: { inInbox: false }, linkedDirectories: [],
    })),
  } as unknown as NavigationQueryIndex);
  let index = inventory("before");
  const owner = new LiveCollections({
    index: async () => index, peers: () => [], todos: async () => [], dependencies: async () => [],
  });
  const p = await pair(undefined, 8191n, owner);
  const request = { collection_id: Id.THREAD_LIST, scope_params: null, page_limit: 1 };
  try {
    const first = await p.read(request);
    if (!first.ok || first.value.kind !== "Page") throw new Error("Missing first page");
    expect(first.value.next_cursor).toBeInstanceOf(Uint8Array);
    const second = await p.read({ ...request, cursor: first.value.next_cursor });
    for (const [backend, expected] of [["codex", first], ["claude", second]] as const) {
      const anchored = await p.read({ ...request, anchor_id: backend + ":same:id" });
      if (!expected.ok || expected.value.kind !== "Page") throw new Error("Missing page");
      expect(anchored).toMatchObject({ value: { items: expected.value.items } });
      if (!anchored.ok || anchored.value.kind !== "Page") throw new Error("Missing anchor");
      const row = anchored.value.items[0];
      expect(row instanceof Map && row.get(17)).toBe(backend);
    }
    const baseline = await p.read({ ...request, page_limit: 2 });
    if (!baseline.ok || baseline.value.kind !== "Page") throw new Error("Missing baseline");
    index = inventory("after");
    const update = await p.read({ ...request, page_limit: 2, known_baseline: baseline.value });
    expect(update).toMatchObject({ value: { kind: "Delta", total_hint: 2,
      ops: [{ kind: "Keep", prior_idx: 0 }, { kind: "Insert" }] } });
    if (!update.ok || update.value.kind !== "Delta") throw new Error("Missing delta");
    const op = update.value.ops[1];
    expect(op.kind === "Insert" && op.item instanceof Map && [op.item.get(17), op.item.get(4)])
      .toEqual(["claude", "after"]);
    expect(await p.read({ ...request, cursor: first.value.next_cursor }))
      .toMatchObject({ error: { code: E.ERR_CURSOR_EXPIRED } });
  } finally {
    p.close();
  }
});

it.each([Id.THREAD_LIST, Id.PROJECT_DIRS, Id.PEER_DIRECTORY])("rejects unsupported inventory scope for %i", async collection_id => {
  const owner = new LiveCollections({
    index: async () => ({ threads: [], directories: [] } as unknown as NavigationQueryIndex),
    peers: () => [], todos: async () => [], dependencies: async () => [],
  });
  const p = await pair(undefined, 8191n, owner);
  try {
    await expect(owner.forRead({ collection_id, scope_params: tuple("unknown") }, new AbortController().signal))
      .rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
    expect(await p.read({ collection_id, scope_params: tuple("unknown") }))
      .toMatchObject({ ok: false, error: { code: E.ERR_SCOPE_DENIED } });
  } finally {
    p.close();
  }
});

it("recovers the actual snapshot epoch when late Control traffic belongs to a replaced log", async () => {
  const publisher = new PeerDirectoryPublisher(42n, [directoryPeer("live")]);
  const p = await pair(publisher);
  try {
    const stale = { lane: 1 as const, frameType: 8, streamId: 0, flags: 0,
      payload: encodeCbor(tuple(41n, 10n, 11n, [], [])) };
    await p.clientBridge.handle(stale, new AbortController().signal);
    expect(p.clientBridge.directory).toEqual(publisher.snapshot());
    publisher.change(directoryPeer("added"));
    publisher.flush();
    await new Promise(resolve => setImmediate(resolve));
    expect(p.clientBridge.directory).toEqual(publisher.snapshot());
    expect(p.pages()).toBe(1);
  } finally {
    p.close();
  }
});

it("serves full PWF3 workspace branches and commits via directoryGitStatus when the index holds compacted gitStatus", async () => {
  const fullGitStatus = {
    currentBranch: "main",
    originRepository: "github.com/org/repo",
    branches: ["main", "feat/compact"],
    recentCommits: [{ sha: "abcdef1234", shortSha: "abcdef1", committedAt: 100, subject: "compact" }],
  };
  const compacted = compactNavigationDirectoryGitStatus(fullGitStatus);
  expect(compacted?.branches).toBeUndefined();
  expect(compacted?.recentCommits).toBeUndefined();
  const index = {
    threads: [{ id: "t", source: "codex", title: "T", inbox: { inInbox: false }, linkedDirectories: [{ id: "d", path: "/repo" }] }],
    directories: [{ key: "d", label: "repo", path: "/repo", gitStatus: compacted }],
  } as unknown as NavigationQueryIndex;
  const owner = new LiveCollections({
    index: async () => index,
    directoryGitStatus: (key) => (key === "d" ? fullGitStatus : undefined),
    peers: () => [],
    todos: async () => [],
    dependencies: async () => [],
  });
  const p = await pair(undefined, 8191n, owner);
  try {
    const branches = await p.read({ collection_id: Id.WORKSPACE_BRANCHES, scope_params: tuple("d") });
    expect(branches).toMatchObject({ ok: true, value: { items: expect.arrayContaining([expect.any(Map)]) } });
    if (branches.ok && branches.value.kind === "Page") {
      expect(branches.value.items).toHaveLength(2);
    }
    const commits = await p.read({ collection_id: Id.WORKSPACE_COMMITS, scope_params: tuple("d") });
    expect(commits).toMatchObject({ ok: true, value: { items: [tuple("abcdef1234", "abcdef1", "compact", 100)] } });
    const dirs = await p.read({ collection_id: Id.WORKSPACE_DIRS, scope_params: tuple("t", "codex") });
    expect(dirs).toMatchObject({ ok: true, value: { items: [expect.any(Map)] } });
    if (dirs.ok && dirs.value.kind === "Page") {
      const row = dirs.value.items[0] as Map<number, unknown>;
      expect(row.get(5)).toBe("abcdef1"); // headShaShort
      expect(row.get(9)).toBe(2); // branchCount
      expect(row.get(10)).toBe(1); // commitCount
    }
  } finally {
    p.close();
  }
});

it("isolates directoryGitStatus caches per AuthorizedInventory sharing the same NavigationQueryIndex", async () => {
  const compacted = compactNavigationDirectoryGitStatus({ currentBranch: "main", branches: ["main"] });
  const sharedIndex = {
    threads: [{ id: "t", source: "codex", title: "T", inbox: { inInbox: false }, linkedDirectories: [{ id: "d", path: "/repo" }] }],
    directories: [{ key: "d", label: "repo", path: "/repo", gitStatus: compacted }],
  } as unknown as NavigationQueryIndex;
  const ownerA = new LiveCollections({
    index: async () => sharedIndex,
    directoryGitStatus: () => ({ currentBranch: "main", branches: ["alpha"] }),
    peers: () => [],
    todos: async () => [],
    dependencies: async () => [],
  });
  const ownerB = new LiveCollections({
    index: async () => sharedIndex,
    directoryGitStatus: () => ({ currentBranch: "main", branches: ["beta", "gamma"] }),
    peers: () => [],
    todos: async () => [],
    dependencies: async () => [],
  });
  const pairA = await pair(undefined, 8191n, ownerA);
  const pairB = await pair(undefined, 8191n, ownerB);
  try {
    const resA = await pairA.read({ collection_id: Id.WORKSPACE_BRANCHES, scope_params: tuple("d") });
    const resB = await pairB.read({ collection_id: Id.WORKSPACE_BRANCHES, scope_params: tuple("d") });
    expect(resA.ok && resA.value.kind === "Page" ? resA.value.items.length : -1).toBe(1);
    expect(resB.ok && resB.value.kind === "Page" ? resB.value.items.length : -1).toBe(2);
  } finally {
    pairA.close();
    pairB.close();
  }
});
