import { expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { NavigationQueryPage, NavigationQueryRequest, NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { createNavigationQuerySnapshot, type NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import { NavigationWindowQueries } from "../../renderer/src/lib/navigation-window-queries";
import { NavigationQueryStore } from "../app-server/navigation-query-store";
import { NavigationWindowPageDeltas } from "../app-server/navigation-window-page-deltas";

const directoryKey = "directory:/fixture/project";
function thread(i: number): NavigationThreadSummary {
  return { id: `00000000-0000-7000-8000-${String(i).padStart(12, "0")}`, source: "codex", title: `Thread ${i}`,
    titleSource: "explicit", createdAt: 1, updatedAt: 1, threadStatus: "idle", inbox: { inInbox: false },
    linkedDirectories: [{ id: "project", kind: "local", path: "/fixture/project", label: "Project" }] };
}

function fixture(population: number, trays: number, share = true) {
  let store = new NavigationQueryStore();
  let deltas = new NavigationWindowPageDeltas();
  const rows = Array.from({ length: population }, (_, i) => thread(i));
  for (let i = 0; i < trays; i++) {
    rows[2 * i + 1] = { ...rows[2 * i + 1]!, parentThreadId: rows[2 * i]!.id, parentThreadBackend: "codex" };
  }
  const work = { children: 0, candidates: 0 };
  function snapshot() {
    const raw: NavigationQueryIndex = { coverage: { state: "complete" }, threads: rows,
      directories: [{ key: directoryKey, kind: "directory", label: "Project", path: "/fixture/project",
        threadKeys: rows.map((row) => `codex:${row.id}`), needsAttentionCount: 0 }] };
    return createNavigationQuerySnapshot(raw, (stage, count) => {
      if (stage === "children") work.children += count;
      if (stage === "tray-candidates") work.candidates += count;
    });
  }
  let index = snapshot();
  const base = { protocol: 2, consumer: "main-sidebar", inventory: "viewer" } as const;
  const demand = new Map<string, NavigationQueryRequest>([["directory-index", { ...base, query: { kind: "directory-index" } }]]);
  for (let i = 0; i < trays; i++) {
    demand.set(`tray-${i}`, { ...base, query: { kind: "children", directoryKey, parent: { backend: "codex", threadId: rows[2 * i]!.id } } });
  }
  const wire: NavigationQueryPage[] = [];
  const ownerKeys = new Set<readonly string[]>();
  const proofReads: Array<readonly string[] | undefined> = [];
  let loseDefinition = false;
  let loseLookup = false;
  let beforeReply: ((page: NavigationQueryPage) => Promise<void> | undefined) | undefined;
  let beforeProof: (() => Promise<void>) | undefined;
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: async (request, token) => {
    const page = await store.readPage({ request, incremental: true, scopeKey: "viewer", loadIndex: async () => index });
    if (request.query.kind === "children" && page.metadataDependencies) ownerKeys.add(page.metadataDependencies.threadKeys);
    const view = request.windowProjectProofView;
    const patched = token && request.windowPageBase !== undefined
      ? deltas.encode(token, request.windowPageBase, page, view ? { sender: 1, view } : undefined) : page;
    const reply = JSON.parse(JSON.stringify(patched)) as NavigationQueryPage;
    wire.push(reply);
    await beforeReply?.(reply);
    if (loseDefinition && reply.windowProjectProof && reply.metadataDependencies) {
      loseDefinition = false;
      const { threadKeys: _keys, ...remainder } = reply.metadataDependencies;
      return { ...reply, metadataDependencies: undefined, windowProjectProof: { ...reply.windowProjectProof, remainder } };
    }
    return reply;
  }, ...(share ? { getNavigationProjectProof: async (view: string, token: string) => {
    const keys = loseLookup ? undefined : deltas.readProjectProof(1, view, token);
    const reply = keys && structuredClone(keys);
    proofReads.push(reply);
    await beforeProof?.();
    return reply;
  } } : {}) });
  const settled = () => new Promise<void>((resolve) => {
    const check = () => {
      if ([...queries.getSnapshot().resources.values()].every((resource) => !resource.loading)) {
        unsubscribe();
        resolve();
      }
    };
    const unsubscribe = queries.subscribe(check);
    check();
  });
  const publish = () => { index = snapshot(); work.children = 0; work.candidates = 0; };
  const seen = (threadId: string) => queries.invalidate(undefined, undefined, { backend: "codex",
    notification: { method: "navigation/thread/seen", params: { threadId, seenUpdatedAt: 100 } } });
  const replay = (threadId: string) => {
    const events: AgentEvent[] = [{ backend: "codex",
      notification: { method: "thread/started", params: { thread: { id: threadId } } } },
    { backend: "codex", notification: { method: "turn/started", params: { threadId, turn: { id: "turn" } } } }];
    for (const event of events) queries.invalidate(undefined, undefined, event);
    return queries.refresh(undefined, undefined, true);
  };
  return { work, wire, ownerKeys, proofReads, queries, demand, rows, publish, replay, seen, settled,
    beforeReply: (hook: typeof beforeReply) => { beforeReply = hook; },
    beforeProof: (hook: typeof beforeProof) => { beforeProof = hook; },
    loseDefinition: (lookup = false) => { loseDefinition = true; loseLookup = lookup; },
    restart: () => { store = new NavigationQueryStore(); deltas = new NavigationWindowPageDeltas(); } };
}

function unrelatedSeenKeyVisits(f: ReturnType<typeof fixture>, notices: number): number {
  const keys = new WeakSet<readonly unknown[]>();
  for (const [id, resource] of f.queries.getSnapshot().resources) {
    const proof = resource.state.page?.metadataDependencies;
    if (id.startsWith("tray-") && proof) keys.add(proof.threadKeys);
  }
  let visits = 0;
  const includes = Array.prototype.includes;
  const watch = vi.spyOn(Array.prototype, "includes").mockImplementation(function (this: readonly unknown[], value: unknown, from?: number) {
    if (keys.has(this)) visits += this.length;
    return includes.call(this, value, from);
  });
  try {
    for (let i = 0; i < notices; i++) f.seen(`outside-project-${i}`);
  } finally { watch.mockRestore(); }
  return visits;
}

it("sends the common keys of a project only once across its cold trays", async () => {
  const f = fixture(16, 3);
  try {
    f.rows[3] = { ...f.rows[3]!, prs: [{ provider: "github.com", org: "fixture", repo: "work", number: 3,
      state: "pending", url: "https://github.com/fixture/work/pull/3" }] };
    f.publish();
    f.queries.setDemand(f.demand);
    await f.settled();
    expect(f.wire).toHaveLength(4);
    const proofs = f.wire.filter((page) => page.windowProjectProof);
    expect(proofs).toHaveLength(3);
    expect(proofs.filter((page) => page.metadataDependencies)).toHaveLength(1);
    expect(new Set(proofs.map((page) => page.windowProjectProof!.token)).size).toBe(1);
    expect(f.ownerKeys.size).toBe(1);
    expect(f.work).toEqual({ children: 16, candidates: 3 });
    expect(f.proofReads).toHaveLength(0);
    const pages = f.queries.getSnapshot().resources;
    expect(pages.get("tray-0")!.state.page?.metadataDependencies?.prKeys).toEqual([]);
    expect(pages.get("tray-1")!.state.page?.metadataDependencies?.prKeys).toEqual(["github.com/fixture/work#3"]);
  } finally { f.queries.dispose(); }
});

it("keeps one window copy when a proof lookup overtakes the inline definition", async () => {
  const f = fixture(16, 3);
  const definition = Promise.withResolvers<void>();
  f.beforeReply((page) => page.windowProjectProof && page.metadataDependencies ? definition.promise : undefined);
  try {
    f.queries.setDemand(f.demand);
    await f.queries.refresh("tray-1");
    expect(f.proofReads).toHaveLength(1);
    definition.resolve();
    await f.settled();
    const trays = [...f.queries.getSnapshot().resources].filter(([id]) => id.startsWith("tray-"));
    expect(new Set(trays.map(([, resource]) => resource.state.page?.metadataDependencies?.threadKeys)).size).toBe(1);
  } finally { definition.resolve(); f.queries.dispose(); }
});

it("unblocks waiting trays when the inline definition overtakes the proof lookup", async () => {
  const f = fixture(16, 3);
  const definition = Promise.withResolvers<void>();
  const lookup = Promise.withResolvers<void>();
  const lookupStarted = Promise.withResolvers<void>();
  f.beforeReply((page) => page.windowProjectProof && page.metadataDependencies ? definition.promise : undefined);
  f.beforeProof(() => { lookupStarted.resolve(); return lookup.promise; });
  try {
    f.queries.setDemand(f.demand);
    await lookupStarted.promise;
    definition.resolve();
    await f.queries.refresh("tray-0");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.queries.getSnapshot().resources.get("tray-1")?.loading).toBe(false);
    expect(f.proofReads).toHaveLength(1);
  } finally { definition.resolve(); lookup.resolve(); f.queries.dispose(); }
});

it("skips a proof recovery read once discovery has fenced the tray", async () => {
  const f = fixture(16, 1);
  const lookup = Promise.withResolvers<void>();
  const lookupStarted = Promise.withResolvers<void>();
  f.loseDefinition(true);
  f.beforeProof(() => { lookupStarted.resolve(); return lookup.promise; });
  try {
    f.queries.setDemand(f.demand);
    await lookupStarted.promise;
    const child = { ...thread(16), parentThreadId: f.rows[0]!.id, parentThreadBackend: "codex" as const };
    f.rows.push(child);
    f.publish();
    const replay = f.replay(child.id);
    lookup.resolve();
    await replay;
    const tray = f.queries.getSnapshot().resources.get("tray-0")!.state;
    expect(tray.page?.entries.map(({ row }) => row.id)).toContain(child.id);
    expect(f.wire.filter((page) => page.entries.length)).toHaveLength(2);
  } finally { lookup.resolve(); f.queries.dispose(); }
});

it("shares one recovery lookup for concurrent references when the definition is lost", async () => {
  const f = fixture(16, 3);
  try {
    f.loseDefinition();
    f.queries.setDemand(f.demand);
    await f.settled();
    expect(f.wire).toHaveLength(4);
    expect(f.proofReads).toHaveLength(1);
    for (const [id, resource] of f.queries.getSnapshot().resources) {
      expect(resource.state.error).toBeUndefined();
      if (id.startsWith("tray")) expect(resource.state.page?.metadataDependencies?.threadKeys).toHaveLength(16);
    }
  } finally { f.queries.dispose(); }
});

// Five trays need more than one group of concurrent reads. A missed lookup
// must be shared across the entire refresh, including later arrivals.
it("uses full pages after one failed proof lookup across a discovery refresh", async () => {
  const f = fixture(16, 5);
  try {
    f.queries.setDemand(f.demand);
    await f.settled();
    f.loseDefinition(true);
    f.publish();
    f.wire.length = 0;
    await f.replay(f.rows[0]!.id);
    expect(f.proofReads).toHaveLength(1);
    expect(f.wire).toHaveLength(11);
    expect(f.wire.filter((page) => !page.windowProjectProof && page.entries.length && page.metadataDependencies?.threadKeys.length === 16))
      .toHaveLength(5);
    for (const resource of f.queries.getSnapshot().resources.values()) expect(resource.state.error).toBeUndefined();
  } finally { f.queries.dispose(); }
});

it.each([false, true])("discovers an unknown child across a full refresh with owner restart = %s", async (restart) => {
  const f = fixture(16, 3);
  try {
    f.queries.setDemand(f.demand);
    await f.settled();
    const initial = f.queries.getSnapshot().resources.get("tray-0")!.state.page!;
    const child = { ...thread(16), parentThreadId: f.rows[0]!.id, parentThreadBackend: "codex" as const };
    if (restart) f.restart();
    f.rows.push(child);
    f.publish();
    f.wire.length = 0;
    await f.replay(child.id);
    expect(f.wire).toHaveLength(4);
    expect(f.wire.filter((page) => page.windowProjectProof && page.metadataDependencies)).toHaveLength(1);
    expect(f.proofReads).toHaveLength(0);
    const updated = f.queries.getSnapshot().resources.get("tray-0")!.state.page!;
    expect(updated.ownerEpoch === initial.ownerEpoch).toBe(!restart);
    expect(updated.entries.map(({ row }) => row.id).sort()).toEqual([f.rows[1]!.id, child.id].sort());
    expect(updated.metadataDependencies?.threadKeys).toContain(JSON.stringify([null, "codex", child.id]));
  } finally { f.queries.dispose(); }
});

it("keeps all native tray proofs inline for windows without proof support", async () => {
  const f = fixture(16, 3, false);
  try {
    f.queries.setDemand(f.demand);
    await f.settled();
    expect(f.wire.filter((page) => page.entries.length && page.metadataDependencies?.threadKeys.length === 16)).toHaveLength(3);
    expect(f.wire.every((page) => !page.windowProjectProof)).toBe(true);
  } finally { f.queries.dispose(); }
});

it("checks shared membership without scanning each tray and still refreshes for an off-page member", async () => {
  const f = fixture(16, 3);
  try {
    f.queries.setDemand(f.demand);
    await f.settled();
    f.wire.length = 0;
    expect(unrelatedSeenKeyVisits(f, 4)).toBe(0);
    await f.queries.refresh(undefined, undefined, true);
    expect(f.wire).toHaveLength(0);
    f.seen(f.rows.at(-1)!.id);
    await f.queries.refresh(undefined, undefined, true);
    expect(f.wire).toHaveLength(4);
  } finally { f.queries.dispose(); }
});

it.each(["navigation/thread/seen", "turn/started"] as const)("refreshes off-page counts on %s when the proof is too large", async (method) => {
  const f = fixture(513, 1);
  const sibling = { ...f.rows.at(-1)!, inbox: { inInbox: true } };
  try {
    // Without an admitted directory-index descriptor, the tray carries the counts.
    f.demand.delete("directory-index");
    f.rows[f.rows.length - 1] = sibling;
    f.publish();
    f.queries.setDemand(f.demand);
    await f.settled();
    const tray = () => f.queries.getSnapshot().resources.get("tray-0")!.state.page!;
    expect(tray().metadataDependencies).toBeUndefined();
    expect(tray().selectionDirectory?.counts.unread).toBe(1);
    if (method === "navigation/thread/seen") {
      f.rows[f.rows.length - 1] = { ...sibling, inbox: { inInbox: false } };
      f.publish();
      f.seen(sibling.id);
    } else {
      f.rows[f.rows.length - 1] = { ...sibling, threadStatus: "active" };
      f.publish();
      f.queries.invalidate(undefined, undefined, { backend: "codex", navigationDirectoryScope: { version: 1, directoryKeys: [directoryKey] },
        notification: { method, params: { threadId: sibling.id, turn: { id: "turn" } } } });
    }
    await f.queries.refresh(undefined, undefined, true);
    expect(tray().selectionDirectory?.counts).toMatchObject(method === "navigation/thread/seen" ? { unread: 0 } : { active: 1 });
  } finally { f.queries.dispose(); }
});

it("refreshes the indexed project count without rereading an unrelated complete tray", async () => {
  const f = fixture(513, 1);
  const sibling = { ...f.rows.at(-1)!, inbox: { inInbox: true } };
  try {
    f.rows[f.rows.length - 1] = sibling;
    f.publish();
    f.queries.setDemand(f.demand);
    await f.settled();
    expect(f.queries.getSnapshot().resources.get("tray-0")!.state.page?.metadataDependencies).toBeUndefined();
    f.wire.length = 0;
    f.rows[f.rows.length - 1] = { ...sibling, inbox: { inInbox: false } };
    f.publish();
    f.seen(sibling.id);
    await f.queries.refresh(undefined, undefined, true);
    expect(f.wire).toHaveLength(1);
    expect(f.queries.getSnapshot().resources.get("directory-index")!.state.page?.directories?.[0]?.counts.unread).toBe(0);
  } finally { f.queries.dispose(); }
});

it("queues each cold tray read at most once across several waves of replies", async () => {
  const f = fixture(32, 12);
  // Count queue admissions independently of the owner and IPC traffic.
  const waiters = Reflect.get(f.queries, "readWaiters") as Set<unknown> | Map<unknown, unknown>;
  const enqueue = waiters instanceof Set ? vi.spyOn(waiters, "add") : vi.spyOn(waiters, "set");
  try {
    f.queries.setDemand(f.demand);
    await f.settled();
    expect(f.wire).toHaveLength(13);
    expect(enqueue).toHaveBeenCalledTimes(9);
  } finally { enqueue.mockRestore(); f.queries.dispose(); }
});

it("withdraws collapsed trays from the admission queue before handing off a slot", async () => {
  const f = fixture(32, 12);
  const replies = Promise.withResolvers<void>();
  const initialWave = Promise.withResolvers<void>();
  f.beforeReply(() => {
    if (f.wire.length === 4) initialWave.resolve();
    return replies.promise;
  });
  try {
    f.queries.setDemand(f.demand);
    await initialWave.promise;
    f.queries.setDemand(new Map([...f.demand].filter(([id]) => ["directory-index", "tray-1", "tray-8"].includes(id))));
    replies.resolve();
    await f.settled();
    expect(f.wire).toHaveLength(5);
    expect(f.queries.getSnapshot().resources.get("tray-8")!.state.page?.entries[0]?.row.id).toBe(f.rows[17]!.id);
  } finally { replies.resolve(); f.queries.dispose(); }
});
